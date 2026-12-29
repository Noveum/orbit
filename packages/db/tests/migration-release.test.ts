import { afterAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { z } from 'zod';
import { currentLane, laneDatabase } from '../../../scripts/test-env.ts';
import { releaseDatabase } from '../src/migration-release.ts';

const BASE = process.env['DATABASE_URL'] ?? 'postgres://orbit:orbit@localhost:5434/orbit';
const SCRATCH = laneDatabase('orbit_test_migration_release', currentLane());
const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const HUMAN_ACTOR_MIGRATION = 1791120831827;

function urlFor(database: string): string {
  const url = new URL(BASE);
  url.pathname = `/${database}`;
  return url.toString();
}

async function run<T>(url: string, work: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1, prepare: false });
  try {
    return await work(sql);
  } finally {
    await sql.end();
  }
}

async function resetScratch(): Promise<void> {
  await run(urlFor('postgres'), async (sql) => {
    await sql.unsafe(`drop database if exists "${SCRATCH}"`);
    await sql.unsafe(`create database "${SCRATCH}"`);
  });
  await run(urlFor(SCRATCH), (sql) => sql`create extension if not exists pg_trgm`);
}

async function migrateScratch(): Promise<void> {
  await run(urlFor(SCRATCH), async (sql) => {
    await migrate(drizzle({ client: sql }), { migrationsFolder: MIGRATIONS });
  });
}

async function seedHumanActorIssues(sql: postgres.Sql): Promise<void> {
  await sql`
    insert into "user" (id, name, email, handle) values
      ('release-actor-creator', 'Creator', 'actor-creator@example.com', 'actor-creator'),
      ('release-actor-assignee', 'Assignee', 'actor-assignee@example.com', 'actor-assignee'),
      ('release-actor-owner', 'Owner', 'actor-owner@example.com', 'actor-owner')
  `;
  await sql`
    insert into organization (id, name, slug)
    values ('release-actor-org', 'Actor org', 'release-actor-org')
  `;
  await sql`
    insert into team (id, organization_id, name, key)
    values ('release-actor-team', 'release-actor-org', 'Actor team', 'ACTOR')
  `;
  await sql`
    insert into workflow_state (id, organization_id, team_id, name, category, color)
    values ('release-actor-state', 'release-actor-org', 'release-actor-team', 'Todo', 'unstarted', '#111111')
  `;
  await sql`
    insert into issue (
      id, organization_id, team_id, number, identifier, title, state_id,
      creator_id, assignee_id, owner_user_id, updated_at, sync_id
    ) values
      (
        'release-actor-history', 'release-actor-org', 'release-actor-team', 1, 'ACTOR-1',
        'Unowned history', 'release-actor-state', 'release-actor-creator',
        'release-actor-assignee', null, '2026-09-01T00:00:00Z', 79
      ),
      (
        'release-actor-owned', 'release-actor-org', 'release-actor-team', 2, 'ACTOR-2',
        'Preserved owner', 'release-actor-state', 'release-actor-creator',
        'release-actor-assignee', 'release-actor-owner', '2026-09-01T00:00:00Z', 80
      )
  `;
}

async function humanActorBusinessRows(sql: postgres.Sql): Promise<Record<string, unknown>[]> {
  const rows = await sql<{ payload: Record<string, unknown> }[]>`
    select to_jsonb(issue)
      - 'creator_user_id' - 'creator_agent_id' - 'assignee_user_id' - 'assignee_agent_id' as payload
    from issue order by id
  `;
  return rows.map((row) => row.payload);
}

async function humanActorRows(sql: postgres.Sql): Promise<
  {
    id: string;
    creator_user_id: string | null;
    creator_agent_id: string | null;
    assignee_user_id: string | null;
    assignee_agent_id: string | null;
    owner_user_id: string | null;
  }[]
> {
  const rows = await sql<
    {
      id: string;
      creator_user_id: string | null;
      creator_agent_id: string | null;
      assignee_user_id: string | null;
      assignee_agent_id: string | null;
      owner_user_id: string | null;
    }[]
  >`
    select id, creator_user_id, creator_agent_id, assignee_user_id,
      assignee_agent_id, owner_user_id from issue order by id
  `;
  return [...rows];
}

const migrationJournalEntrySchema = z.object({
  idx: z.number().int().nonnegative(),
  version: z.string().min(1),
  when: z.number().int().positive(),
  tag: z.string().min(1),
  breakpoints: z.boolean(),
});

const migrationJournalSchema = z.object({
  version: z.string().min(1),
  dialect: z.string().min(1),
  entries: z.array(migrationJournalEntrySchema).min(1),
});

async function migrationsFolderWithTrailer(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'orbit-release-'));
  await cp(MIGRATIONS, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = migrationJournalSchema.parse(JSON.parse(await readFile(journalPath, 'utf8')));
  const last = journal.entries.at(-1);
  if (last === undefined) throw new Error('the migration journal has no entries to build on');
  const tag = '9999_release_reconcile_probe';
  journal.entries.push({
    idx: last.idx + 1,
    version: last.version,
    when: last.when + 1,
    tag,
    breakpoints: true,
  });
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  await writeFile(join(folder, `${tag}.sql`), 'SELECT 1;\n');
  return folder;
}

describe('database release', () => {
  afterAll(async () => {
    await run(urlFor('postgres'), (sql) => sql.unsafe(`drop database if exists "${SCRATCH}"`));
  }, 30_000);

  it('upgrades the released staleness ledger without changing actor history or workspace settings', async () => {
    await resetScratch();
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const released = migrations.filter((migration) => migration.folderMillis <= 1791997887851);
    expect(released).toHaveLength(32);
    const before = await run(urlFor(SCRATCH), async (sql) => {
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
      for (const migration of released) {
        for (const statement of migration.sql) await sql.unsafe(statement);
        await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`;
      }
      await seedHumanActorIssues(sql);
      await sql`update organization set project_staleness_days = 27 where id = 'release-actor-org'`;
      return humanActorBusinessRows(sql);
    });

    expect(await releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).toEqual({
      mode: 'migrated',
      applied: migrations.length - released.length,
      total: migrations.length,
    });
    await run(urlFor(SCRATCH), async (sql) => {
      expect(await humanActorBusinessRows(sql)).toEqual(before);
      const [organization] = await sql`
        select project_staleness_days from organization where id = 'release-actor-org'
      `;
      expect(organization?.['project_staleness_days']).toBe(27);
      const [staleReason] = await sql`
        select exists (
          select 1 from pg_enum
          where enumtypid = 'notification_reason'::regtype and enumlabel = 'stale'
        ) as present
      `;
      expect(staleReason?.['present']).toBe(true);
      const [creator] = await sql`
        select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'issue' and column_name = 'creator_id'
      `;
      expect(creator?.['is_nullable']).toBe('YES');
      const ledger = await sql`select hash from drizzle.__drizzle_migrations order by created_at`;
      expect(ledger.map((row) => row['hash'])).toEqual(
        migrations.map((migration) => migration.hash),
      );
    });
    expect(await releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).toEqual({
      mode: 'current',
      applied: 0,
      total: migrations.length,
    });
  }, 60_000);

  for (const artifact of ['missing', 'disabled'] as const) {
    it(`upgrades the previous ledger with a ${artifact} compatibility trigger`, async () => {
      await resetScratch();
      const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
      const index = migrations.findIndex((migration) =>
        migration.sql.some((statement) =>
          statement.includes('ALTER COLUMN "creator_id" DROP NOT NULL'),
        ),
      );
      expect(index).toBeGreaterThan(0);
      const previous = migrations.slice(0, index);
      const before = await run(urlFor(SCRATCH), async (sql) => {
        await sql`create schema drizzle`;
        await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
        for (const migration of previous) {
          for (const statement of migration.sql) await sql.unsafe(statement);
          await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`;
        }
        await seedHumanActorIssues(sql);
        if (artifact === 'missing')
          await sql`drop trigger issue_human_actor_compat_trigger on issue`;
        else await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
        return humanActorBusinessRows(sql);
      });
      expect((await releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).mode).toBe('migrated');
      await run(urlFor(SCRATCH), async (sql) => {
        expect(await humanActorBusinessRows(sql)).toEqual(before);
        const [trigger] =
          await sql`select tgenabled from pg_trigger where tgname = 'issue_human_actor_compat_trigger'`;
        expect(trigger?.['tgenabled']).toBe('O');
      });
    }, 60_000);
  }

  it('upgrades the released main ledger before applying notification migrations', async () => {
    await resetScratch();
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const released = migrations.filter((migration) => migration.folderMillis <= 1788724695585);
    expect(released).toHaveLength(18);
    await run(urlFor(SCRATCH), async (sql) => {
      for (const migration of released) {
        for (const statement of migration.sql) await sql.unsafe(statement);
      }
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
      for (const migration of released) {
        await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`;
      }
      await sql`insert into organization (id, name, slug) values ('upgrade-org', 'Upgrade', 'upgrade-org')`;
      await sql`insert into project (id, organization_id, name, slug, health) values ('upgrade-project', 'upgrade-org', 'Preserved', 'preserved', 'at_risk')`;
    });
    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    expect(result.mode).toBe('migrated');
    expect(result.applied).toBe(migrations.length - released.length);
    await run(urlFor(SCRATCH), async (sql) => {
      const [project] = await sql`select health from project where id = 'upgrade-project'`;
      expect(project?.['health']).toBe('at_risk');
      const constraints =
        await sql`select conname from pg_constraint where conname in ('project_health_check', 'project_update_health_check', 'webhook_delivery_processing_claim_check') order by conname`;
      expect(constraints.map((row) => row['conname'])).toEqual([
        'project_health_check',
        'project_update_health_check',
        'webhook_delivery_processing_claim_check',
      ]);
      const ledger = await sql`select hash from drizzle.__drizzle_migrations order by created_at`;
      expect(ledger.map((row) => row['hash'])).toEqual(
        migrations.map((migration) => migration.hash),
      );
    });
  }, 60_000);

  it('baselines a compatible legacy database without touching undeclared data', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`create table legacy_github_mirror (id text primary key, payload text not null)`;
      await sql`insert into legacy_github_mirror (id, payload) values ('pr-1', 'preserve me')`;
      await sql`drop schema drizzle cascade`;
    });

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const ledger = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ hash: string; created_at: string }[]>`
        select hash, created_at from drizzle.__drizzle_migrations order by created_at
      `,
    );
    const preserved = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ payload: string }[]>`select payload from legacy_github_mirror`,
    );

    expect(result.mode).toBe('baselined');
    expect([...ledger]).toEqual(
      migrations.map((migration) => ({
        hash: migration.hash,
        created_at: String(migration.folderMillis),
      })),
    );
    expect([...preserved]).toEqual([{ payload: 'preserve me' }]);
  }, 60_000);

  for (const ledgerState of ['missing', 'prefix'] as const) {
    it(`installs human actor compatibility and backfills a catalog-complete ${ledgerState} ledger`, async () => {
      await resetScratch();
      await migrateScratch();
      await run(urlFor(SCRATCH), async (sql) => {
        await sql`drop trigger issue_human_actor_compat_trigger on issue`;
        await sql`drop function sync_issue_human_actors()`;
        await seedHumanActorIssues(sql);
        if (ledgerState === 'missing') {
          await sql`drop schema drizzle cascade`;
        } else {
          await sql`delete from drizzle.__drizzle_migrations where created_at >= ${HUMAN_ACTOR_MIGRATION}`;
        }
      });

      const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(first.mode).toBe('baselined');
      const issues = await run(
        urlFor(SCRATCH),
        (sql) => sql<
          {
            id: string;
            creator_user_id: string | null;
            creator_agent_id: string | null;
            assignee_user_id: string | null;
            assignee_agent_id: string | null;
            owner_user_id: string | null;
            timestamp_preserved: boolean;
            sync_id: number;
          }[]
        >`
          select id, creator_user_id, creator_agent_id, assignee_user_id,
            assignee_agent_id, owner_user_id,
            updated_at = '2026-09-01T00:00:00Z'::timestamptz as timestamp_preserved,
            sync_id::integer as sync_id
          from issue
          order by id
        `,
      );
      expect([...issues]).toEqual([
        {
          id: 'release-actor-history',
          creator_user_id: 'release-actor-creator',
          creator_agent_id: null,
          assignee_user_id: 'release-actor-assignee',
          assignee_agent_id: null,
          owner_user_id: null,
          timestamp_preserved: true,
          sync_id: 79,
        },
        {
          id: 'release-actor-owned',
          creator_user_id: 'release-actor-creator',
          creator_agent_id: null,
          assignee_user_id: 'release-actor-assignee',
          assignee_agent_id: null,
          owner_user_id: 'release-actor-owner',
          timestamp_preserved: true,
          sync_id: 80,
        },
      ]);

      await run(urlFor(SCRATCH), async (sql) => {
        await sql`delete from "user" where id = 'release-actor-owner'`;
        await sql`update issue set assignee_id = null where id = 'release-actor-history'`;
      });
      const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(second.mode).toBe('current');
      const retained = await run(
        urlFor(SCRATCH),
        (sql) => sql<
          { id: string; assignee_user_id: string | null; owner_user_id: string | null }[]
        >`
          select id, assignee_user_id, owner_user_id from issue order by id
        `,
      );
      expect([...retained]).toEqual([
        {
          id: 'release-actor-history',
          assignee_user_id: null,
          owner_user_id: null,
        },
        {
          id: 'release-actor-owned',
          assignee_user_id: 'release-actor-assignee',
          owner_user_id: null,
        },
      ]);
      const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
      const ledger = await run(
        urlFor(SCRATCH),
        (sql) => sql<{ hash: string }[]>`
          select hash from drizzle.__drizzle_migrations order by created_at
        `,
      );
      expect(ledger.map((row) => row.hash)).toEqual(migrations.map((migration) => migration.hash));
    }, 60_000);
  }

  it('repairs missing and disabled human actor artifacts with a current ledger', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`drop trigger issue_human_actor_compat_trigger on issue`;
      await sql`drop function sync_issue_human_actors()`;
    });

    const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    expect(first.mode).toBe('current');
    await run(urlFor(SCRATCH), async (sql) => {
      await seedHumanActorIssues(sql);
      const [issue] = await sql`
        select creator_user_id, assignee_user_id, owner_user_id
        from issue where id = 'release-actor-history'
      `;
      expect(issue).toEqual({
        creator_user_id: 'release-actor-creator',
        assignee_user_id: 'release-actor-assignee',
        owner_user_id: 'release-actor-assignee',
      });
      await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
    });

    const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    expect(second.mode).toBe('current');
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`
        update issue set assignee_id = 'release-actor-creator'
        where id = 'release-actor-history'
      `;
      const [issue] = await sql`
        select assignee_user_id, owner_user_id from issue where id = 'release-actor-history'
      `;
      expect(issue).toEqual({
        assignee_user_id: 'release-actor-creator',
        owner_user_id: 'release-actor-assignee',
      });
    });
  }, 60_000);

  for (const [ledgerState, artifactState] of [
    ['missing', 'missing'],
    ['prefix', 'disabled'],
    ['current', 'legacy-function'],
  ] as const) {
    it(`retains Agent history while restoring current compatibility for ${ledgerState} ledger and ${artifactState} artifacts`, async () => {
      await resetScratch();
      await migrateScratch();
      const before = await run(urlFor(SCRATCH), async (sql) => {
        await seedHumanActorIssues(sql);
        await sql`update issue set owner_user_id = null where id = 'release-actor-history'`;
        await sql`
          insert into agent_identity (
            id, organization_id, owner_user_id, name, owner_name_snapshot, client_name_snapshot
          ) values (
            'release-agent', 'release-actor-org', 'release-actor-creator',
            'Agent', 'Creator', 'Client'
          )
        `;
        await sql`
          insert into issue (
            id, organization_id, team_id, number, identifier, title, state_id,
            creator_agent_id, assignee_agent_id, owner_user_id, created_at, updated_at, sync_id
          ) values (
            'release-agent-history', 'release-actor-org', 'release-actor-team', 3, 'ACTOR-3',
            'Agent history', 'release-actor-state', 'release-agent', 'release-agent',
            'release-actor-owner', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 81
          )
        `;
        await sql`update issue set owner_user_id = null where id = 'release-agent-history'`;
        if (artifactState === 'missing') {
          await sql`drop trigger issue_human_actor_compat_trigger on issue`;
          await sql`drop function sync_issue_human_actors()`;
        } else if (artifactState === 'disabled') {
          await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
        } else {
          const original = readMigrationFiles({ migrationsFolder: MIGRATIONS })
            .find((migration) => migration.folderMillis === HUMAN_ACTOR_MIGRATION)
            ?.sql.find((statement) =>
              statement.trimStart().startsWith('CREATE FUNCTION sync_issue_human_actors()'),
            );
          if (original === undefined)
            throw new Error('The original compatibility function is missing.');
          await sql.unsafe(original.replace('CREATE FUNCTION ', 'CREATE OR REPLACE FUNCTION '));
        }
        if (ledgerState === 'missing') await sql`drop schema drizzle cascade`;
        if (ledgerState === 'prefix') {
          await sql`delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)`;
        }
        return [...(await sql`select to_jsonb(issue) as payload from issue order by id`)];
      });

      const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(first.mode).toBe(ledgerState === 'current' ? 'current' : 'baselined');
      const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(second.mode).toBe('current');
      await run(urlFor(SCRATCH), async (sql) => {
        const after = await sql`select to_jsonb(issue) as payload from issue order by id`;
        expect([...after]).toEqual(before);
        await sql`
          update issue set assignee_user_id = null, assignee_agent_id = null
          where id = 'release-agent-history'
        `;
        const [issue] = await sql`
          select creator_id, creator_user_id, creator_agent_id, assignee_id,
            assignee_user_id, assignee_agent_id, owner_user_id
          from issue where id = 'release-agent-history'
        `;
        expect(issue).toEqual({
          creator_id: null,
          creator_user_id: null,
          creator_agent_id: 'release-agent',
          assignee_id: null,
          assignee_user_id: null,
          assignee_agent_id: null,
          owner_user_id: null,
        });
        await sql`
          insert into issue (
            id, organization_id, team_id, number, identifier, title, state_id, creator_agent_id
          ) values (
            'release-agent-after', 'release-actor-org', 'release-actor-team', 4, 'ACTOR-4',
            'New Agent row', 'release-actor-state', 'release-agent'
          )
        `;
        const [created] =
          await sql`select creator_id, creator_agent_id from issue where id = 'release-agent-after'`;
        expect(created).toEqual({ creator_id: null, creator_agent_id: 'release-agent' });
      });
    }, 60_000);
  }

  it('repairs each Human mirror independently on mixed Actor rows without changing history', async () => {
    await resetScratch();
    await migrateScratch();
    const before = await run(urlFor(SCRATCH), async (sql) => {
      await seedHumanActorIssues(sql);
      await sql`
        insert into agent_identity (
          id, organization_id, owner_user_id, name, owner_name_snapshot, client_name_snapshot
        ) values ('release-mixed-agent', 'release-actor-org', 'release-actor-owner', 'Agent', 'Owner', 'Client')
      `;
      await sql`
        update issue set creator_user_id = null, creator_agent_id = 'release-mixed-agent'
        where id = 'release-actor-history'
      `;
      await sql`update issue set owner_user_id = null where id = 'release-actor-history'`;
      await sql`
        update issue set assignee_user_id = null, assignee_agent_id = 'release-mixed-agent'
        where id = 'release-actor-owned'
      `;
      await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
      await sql`
        update issue set assignee_id = 'release-actor-creator' where id = 'release-actor-history'
      `;
      await sql`
        update issue set creator_id = 'release-actor-owner' where id = 'release-actor-owned'
      `;
      return await humanActorBusinessRows(sql);
    });

    await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    expect(await run(urlFor(SCRATCH), humanActorBusinessRows)).toEqual(before);
    expect(await run(urlFor(SCRATCH), humanActorRows)).toEqual([
      {
        id: 'release-actor-history',
        creator_user_id: null,
        creator_agent_id: 'release-mixed-agent',
        assignee_user_id: 'release-actor-creator',
        assignee_agent_id: null,
        owner_user_id: null,
      },
      {
        id: 'release-actor-owned',
        creator_user_id: 'release-actor-owner',
        creator_agent_id: null,
        assignee_user_id: null,
        assignee_agent_id: 'release-mixed-agent',
        owner_user_id: 'release-actor-owner',
      },
    ]);
  }, 60_000);

  for (const [artifactState, pendingBaseline] of [
    ['disabled', false],
    ['missing', false],
    ['disabled', true],
  ] as const) {
    it(`repairs human fields with a ${artifactState} trigger and ${pendingBaseline ? 'pending' : 'current'} ledger without changing owners`, async () => {
      await resetScratch();
      await migrateScratch();
      await run(urlFor(SCRATCH), async (sql) => {
        await seedHumanActorIssues(sql);
        await sql`update issue set owner_user_id = null where id = 'release-actor-history'`;
        if (artifactState === 'disabled') {
          await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
        } else {
          await sql`drop trigger issue_human_actor_compat_trigger on issue`;
          await sql`drop function sync_issue_human_actors()`;
        }
        await sql`
          update issue
          set creator_id = 'release-actor-owner', assignee_id = 'release-actor-creator',
            updated_at = '2026-10-05T00:00:00Z', sync_id = 179
          where id = 'release-actor-history'
        `;
        await sql`
          update issue
          set creator_id = 'release-actor-owner', assignee_id = null,
            updated_at = '2026-10-05T00:00:00Z', sync_id = 180
          where id = 'release-actor-owned'
        `;
        await sql`
          insert into issue (
            id, organization_id, team_id, number, identifier, title, state_id,
            creator_id, assignee_id, updated_at, sync_id
          ) values (
            'release-actor-gap-insert', 'release-actor-org', 'release-actor-team', 3,
            'ACTOR-3', 'Legacy insert during trigger outage', 'release-actor-state',
            'release-actor-creator', 'release-actor-assignee', '2026-10-05T00:00:00Z', 181
          )
        `;
      });
      const businessBefore = await run(urlFor(SCRATCH), humanActorBusinessRows);
      const folder = pendingBaseline ? await migrationsFolderWithTrailer() : MIGRATIONS;

      try {
        const first = await releaseDatabase(urlFor(SCRATCH), folder);
        expect(first.mode).toBe(pendingBaseline ? 'baselined' : 'current');
        const repaired = await run(urlFor(SCRATCH), humanActorRows);
        expect(repaired).toEqual([
          {
            id: 'release-actor-gap-insert',
            creator_user_id: 'release-actor-creator',
            creator_agent_id: null,
            assignee_user_id: 'release-actor-assignee',
            assignee_agent_id: null,
            owner_user_id: null,
          },
          {
            id: 'release-actor-history',
            creator_user_id: 'release-actor-owner',
            creator_agent_id: null,
            assignee_user_id: 'release-actor-creator',
            assignee_agent_id: null,
            owner_user_id: null,
          },
          {
            id: 'release-actor-owned',
            creator_user_id: 'release-actor-owner',
            creator_agent_id: null,
            assignee_user_id: null,
            assignee_agent_id: null,
            owner_user_id: 'release-actor-owner',
          },
        ]);
        expect(await run(urlFor(SCRATCH), humanActorBusinessRows)).toEqual(businessBefore);

        const second = await releaseDatabase(urlFor(SCRATCH), folder);
        expect(second).toEqual({ ...first, mode: 'current' });
        expect(await run(urlFor(SCRATCH), humanActorRows)).toEqual(repaired);
        expect(await run(urlFor(SCRATCH), humanActorBusinessRows)).toEqual(businessBefore);

        await run(urlFor(SCRATCH), async (sql) => {
          await sql`
            update issue set creator_id = 'release-actor-owner', assignee_id = 'release-actor-owner'
            where id = 'release-actor-gap-insert'
          `;
          const [issue] = await sql`
            select creator_user_id, creator_agent_id, assignee_user_id, assignee_agent_id,
              owner_user_id from issue where id = 'release-actor-gap-insert'
          `;
          expect(issue).toEqual({
            creator_user_id: 'release-actor-owner',
            creator_agent_id: null,
            assignee_user_id: 'release-actor-owner',
            assignee_agent_id: null,
            owner_user_id: 'release-actor-owner',
          });
        });
      } finally {
        if (pendingBaseline) await rm(folder, { recursive: true, force: true });
      }
    }, 60_000);
  }

  it('does not silently baseline a missing webhook ownership constraint', async () => {
    await resetScratch();
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const constraintIndex = migrations.findIndex((migration) =>
      migration.sql.some((statement) =>
        statement.includes('ADD CONSTRAINT "webhook_delivery_processing_claim_check"'),
      ),
    );
    expect(constraintIndex).toBeGreaterThan(0);
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
      for (const migration of migrations.slice(0, constraintIndex)) {
        for (const statement of migration.sql) await sql.unsafe(statement);
        await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`;
      }
    });
    await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const rows = await run(
      urlFor(SCRATCH),
      (sql) =>
        sql`select convalidated from pg_constraint where conname = 'webhook_delivery_processing_claim_check'`,
    );
    expect([...rows]).toEqual([{ convalidated: true }]);
  }, 60_000);

  it('reconciles objects owned by already-applied migrations when a later migration is pending', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`alter table webhook_delivery drop constraint webhook_delivery_processing_claim_check`;
      await sql`drop trigger notification_deduplicated_target_trigger on notification`;
      await sql`drop function validate_notification_deduplicated_target()`;
      await sql`drop trigger notification_delivery_deduplicated_target_trigger on notification_delivery`;
      await sql`drop function validate_notification_delivery_deduplicated_target()`;
    });

    const folder = await migrationsFolderWithTrailer();
    let mode: string;
    try {
      const result = await releaseDatabase(urlFor(SCRATCH), folder);
      mode = result.mode;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }

    const constraint = await run(
      urlFor(SCRATCH),
      (sql) =>
        sql`select convalidated from pg_constraint where conname = 'webhook_delivery_processing_claim_check'`,
    );
    const triggers = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ trigger_name: string; valid: boolean }[]>`
        select
          trigger.tgname as trigger_name,
          trigger.tgdeferrable
            and trigger.tginitdeferred
            and trigger.tgenabled = 'O'
            and trigger.tgconstraint <> 0 as valid
        from pg_trigger trigger
        inner join pg_class relation on relation.oid = trigger.tgrelid
        inner join pg_namespace namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = 'public'
          and trigger.tgname in (
            'notification_deduplicated_target_trigger',
            'notification_delivery_deduplicated_target_trigger'
          )
        order by trigger.tgname
      `,
    );

    expect(mode).toBe('baselined');
    expect([...constraint]).toEqual([{ convalidated: true }]);
    expect([...triggers]).toEqual([
      { trigger_name: 'notification_deduplicated_target_trigger', valid: true },
      { trigger_name: 'notification_delivery_deduplicated_target_trigger', valid: true },
    ]);
  }, 60_000);

  it('runs a pending migration that only adds a check instead of baselining it away', async () => {
    await resetScratch();
    await migrateScratch();
    const source = await readFile(join(MIGRATIONS, '0021_mixed_dust.sql'), 'utf8');
    const statement = source
      .split('--> statement-breakpoint')
      .map((part) => part.trim())
      .find((part) => part.includes('ADD CONSTRAINT "github_pull_request_head_epoch_check"'));
    expect(statement).toBeDefined();

    await run(urlFor(SCRATCH), async (sql) => {
      await sql`alter table github_pull_request drop constraint github_pull_request_head_epoch_check`;
    });

    const folder = await mkdtemp(join(tmpdir(), 'orbit-release-pending-check-'));
    await cp(MIGRATIONS, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = migrationJournalSchema.parse(JSON.parse(await readFile(journalPath, 'utf8')));
    const last = journal.entries.at(-1);
    if (last === undefined) throw new Error('the migration journal has no entries to build on');
    const tag = '9999_release_pending_check_probe';
    journal.entries.push({
      idx: last.idx + 1,
      version: last.version,
      when: last.when + 1,
      tag,
      breakpoints: true,
    });
    await writeFile(journalPath, JSON.stringify(journal, null, 2));
    await writeFile(join(folder, `${tag}.sql`), `${statement ?? ''}\n`);

    let mode = '';
    try {
      mode = (await releaseDatabase(urlFor(SCRATCH), folder)).mode;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }

    expect(mode).toBe('migrated');
    const constraint = await run(
      urlFor(SCRATCH),
      (sql) =>
        sql`select convalidated from pg_constraint where conname = 'github_pull_request_head_epoch_check'`,
    );
    expect([...constraint]).toEqual([{ convalidated: true }]);
  }, 60_000);

  it('does not route a same-named check on another table to the migration path', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`alter table github_pull_request drop constraint github_pull_request_head_epoch_check`;
    });

    const folder = await mkdtemp(join(tmpdir(), 'orbit-release-stray-check-'));
    await cp(MIGRATIONS, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = migrationJournalSchema.parse(JSON.parse(await readFile(journalPath, 'utf8')));
    const last = journal.entries.at(-1);
    if (last === undefined) throw new Error('the migration journal has no entries to build on');
    const tag = '9999_release_stray_check_probe';
    journal.entries.push({
      idx: last.idx + 1,
      version: last.version,
      when: last.when + 1,
      tag,
      breakpoints: true,
    });
    await writeFile(journalPath, JSON.stringify(journal, null, 2));
    await writeFile(
      join(folder, `${tag}.sql`),
      'ALTER TABLE "notification" ADD CONSTRAINT "github_pull_request_head_epoch_check" CHECK (true);\n',
    );

    try {
      await expect(releaseDatabase(urlFor(SCRATCH), folder)).rejects.toThrow('still incompatible');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }

    const stray = await run(
      urlFor(SCRATCH),
      (sql) =>
        sql`select count(*)::int as count from pg_constraint where conname = 'github_pull_request_head_epoch_check' and conrelid = 'notification'::regclass`,
    );
    expect([...stray]).toEqual([{ count: 0 }]);
  }, 60_000);

  it('restores deferred audit triggers while baselining a schema-pushed catalog', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`drop trigger notification_deduplicated_target_trigger on notification`;
      await sql`drop function validate_notification_deduplicated_target()`;
      await sql`drop trigger notification_delivery_deduplicated_target_trigger on notification_delivery`;
      await sql`drop function validate_notification_delivery_deduplicated_target()`;
      await sql`drop schema drizzle cascade`;
    });

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const triggers = await run(
      urlFor(SCRATCH),
      (sql) => sql<
        {
          trigger_name: string;
          table_name: string;
          function_name: string;
          deferrable: boolean;
          initially_deferred: boolean;
          enabled: string;
          constraint_trigger: boolean;
        }[]
      >`
        select
          trigger.tgname as trigger_name,
          relation.relname as table_name,
          procedure.proname as function_name,
          trigger.tgdeferrable as deferrable,
          trigger.tginitdeferred as initially_deferred,
          trigger.tgenabled as enabled,
          trigger.tgconstraint <> 0 as constraint_trigger
        from pg_trigger trigger
        inner join pg_class relation on relation.oid = trigger.tgrelid
        inner join pg_namespace namespace on namespace.oid = relation.relnamespace
        inner join pg_proc procedure on procedure.oid = trigger.tgfoid
        where namespace.nspname = 'public'
          and trigger.tgname in (
            'notification_deduplicated_target_trigger',
            'notification_delivery_deduplicated_target_trigger'
          )
        order by trigger.tgname
      `,
    );

    expect(result.mode).toBe('baselined');
    expect([...triggers]).toEqual([
      {
        trigger_name: 'notification_deduplicated_target_trigger',
        table_name: 'notification',
        function_name: 'validate_notification_deduplicated_target',
        deferrable: true,
        initially_deferred: true,
        enabled: 'O',
        constraint_trigger: true,
      },
      {
        trigger_name: 'notification_delivery_deduplicated_target_trigger',
        table_name: 'notification_delivery',
        function_name: 'validate_notification_delivery_deduplicated_target',
        deferrable: true,
        initially_deferred: true,
        enabled: 'O',
        constraint_trigger: true,
      },
    ]);
  }, 60_000);

  it('reconciles historical data backfills before baselining a legacy database', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`
        insert into "user" (id, name, email, handle)
        values ('release-user', 'Release user', 'release@example.com', 'release-user')
      `;
      await sql`
        insert into organization (id, name, slug)
        values ('release-org', 'Release org', 'release-org')
      `;
      await sql`
        insert into attachment (
          id, organization_id, parent_type, parent_id, file_name, content_type,
          size, storage_key, uploaded_by_id, created_at, upload_expires_at
        ) values (
          'release-attachment', 'release-org', 'issue', 'issue-1', 'proof.txt',
          'text/plain', 1, 'release/proof.txt', 'release-user',
          '2026-08-14T00:00:00Z', '2027-01-01T00:00:00Z'
        )
      `;
      await sql`drop schema drizzle cascade`;
    });

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const [attachment] = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ upload_expires_at: string | null }[]>`
        select upload_expires_at::text as upload_expires_at
        from attachment
        where id = 'release-attachment'
      `,
    );

    expect(result.mode).toBe('baselined');
    expect(attachment?.upload_expires_at).toBe('2026-08-14 00:15:00+00');
  }, 60_000);

  it('queues current pull request heads while baselining a catalog-complete database', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`
        insert into "user" (id, name, email, handle)
        values ('release-github-user', 'Release GitHub user', 'release-github@example.com', 'release-github')
      `;
      await sql`
        insert into organization (id, name, slug)
        values ('release-github-org', 'Release GitHub org', 'release-github-org')
      `;
      await sql`
        insert into integration (id, organization_id, provider, external_id, connected_by_id)
        values (
          'release-github-integration', 'release-github-org', 'github',
          'release-github-installation', 'release-github-user'
        )
      `;
      await sql`
        insert into github_repository_sync (
          id, organization_id, integration_id, repository_id, repository_name, installation_id
        ) values (
          'release-github-repository', 'release-github-org', 'release-github-integration',
          '99', 'acme/web', 'release-github-installation'
        )
      `;
      await sql`
        insert into github_pull_request (
          id, organization_id, repository_sync_id, repository_id, repository_name,
          number, url, head_sha, state, merged
        ) values
          (
            'release-github-pull-open', 'release-github-org', 'release-github-repository',
            '99', 'acme/web', 1, 'https://github.com/acme/web/pull/1',
            '0123456789abcdef0123456789abcdef01234567', 'open', false
          ),
          (
            'release-github-pull-draft', 'release-github-org', 'release-github-repository',
            '99', 'acme/web', 2, 'https://github.com/acme/web/pull/2',
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'draft', false
          ),
          (
            'release-github-pull-approved', 'release-github-org', 'release-github-repository',
            '99', 'acme/web', 3, 'https://github.com/acme/web/pull/3',
            'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'approved', false
          ),
          (
            'release-github-pull-changes', 'release-github-org', 'release-github-repository',
            '99', 'acme/web', 4, 'https://github.com/acme/web/pull/4',
            'cccccccccccccccccccccccccccccccccccccccc', 'changes_requested', false
          ),
          (
            'release-github-pull-closed', 'release-github-org', 'release-github-repository',
            '99', 'acme/web', 5, 'https://github.com/acme/web/pull/5',
            'dddddddddddddddddddddddddddddddddddddddd', 'closed', false
          )
      `;
      await sql`drop schema drizzle cascade`;
    });

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const jobs = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ head_sha: string; status: string; trigger_kind: string; attempts: number }[]>`
        select head_sha, status, trigger_kind, attempts
        from github_check_head_reconciliation
        where organization_id = 'release-github-org'
        order by head_sha
      `,
    );

    expect(result.mode).toBe('baselined');
    expect([...jobs]).toEqual([
      {
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        status: 'pending',
        trigger_kind: 'migration_bootstrap',
        attempts: 0,
      },
      {
        head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 'pending',
        trigger_kind: 'migration_bootstrap',
        attempts: 0,
      },
      {
        head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        status: 'pending',
        trigger_kind: 'migration_bootstrap',
        attempts: 0,
      },
      {
        head_sha: 'cccccccccccccccccccccccccccccccccccccccc',
        status: 'pending',
        trigger_kind: 'migration_bootstrap',
        attempts: 0,
      },
    ]);
  }, 60_000);

  it('refuses to baseline when a historical data invariant cannot be reconciled safely', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`
        insert into organization (id, name, slug)
        values ('numbering-org', 'Numbering org', 'numbering-org')
      `;
      await sql`
        insert into cycle (
          id, organization_id, number, starts_at, ends_at, created_at
        ) values
          (
            'later-cycle', 'numbering-org', 10, '2026-08-15T00:00:00Z',
            '2026-08-22T00:00:00Z', '2026-08-10T00:00:00Z'
          ),
          (
            'earlier-cycle', 'numbering-org', 20, '2026-08-01T00:00:00Z',
            '2026-08-08T00:00:00Z', '2026-07-28T00:00:00Z'
          )
      `;
      await sql`drop schema drizzle cascade`;
    });

    await expect(releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).rejects.toThrow(
      'historical cycle numbering backfill',
    );
  }, 60_000);

  it('rejects a changed hash in an applied migration', async () => {
    await resetScratch();
    await migrateScratch();
    await run(
      urlFor(SCRATCH),
      (sql) => sql`
      update drizzle.__drizzle_migrations
      set hash = 'changed-after-application'
      where created_at = (select max(created_at) from drizzle.__drizzle_migrations)
    `,
    );

    await expect(releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).rejects.toThrow(
      'does not match the committed migration',
    );
  }, 60_000);

  it('refuses a superseded unpublished PR1 migration without changing its ledger or Owner history', async () => {
    await resetScratch();
    const historical = readMigrationFiles({ migrationsFolder: MIGRATIONS }).filter(
      (migration) => migration.folderMillis <= HUMAN_ACTOR_MIGRATION,
    );
    const superseded = await readFile(
      new URL('./migrations/fixtures/0030_before_owner_review.sql', import.meta.url),
      'utf8',
    );
    const supersededHash = createHash('sha256').update(superseded).digest('hex');
    expect(supersededHash).toBe('be5f9ac8863434e90c9660ef83743e3a20bb1a0e14e463925de0cd2077f49f5e');
    expect(supersededHash).not.toBe(historical.at(-1)?.hash);
    const before = await run(urlFor(SCRATCH), async (sql) => {
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
      for (const migration of historical) {
        const supersededExpansion = migration.folderMillis === HUMAN_ACTOR_MIGRATION;
        await sql.begin(async (tx) => {
          for (const statement of supersededExpansion
            ? superseded.split('--> statement-breakpoint')
            : migration.sql) {
            await tx.unsafe(statement);
          }
          await tx`
            insert into drizzle.__drizzle_migrations (hash, created_at)
            values (${supersededExpansion ? supersededHash : migration.hash}, ${migration.folderMillis})
          `;
        });
      }
      await seedHumanActorIssues(sql);
      return {
        ledger: [
          ...(await sql`select id, hash, created_at::text from drizzle.__drizzle_migrations order by id`),
        ],
        issues: [...(await sql`select to_jsonb(issue) as payload from issue order by id`)],
      };
    });

    await expect(releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).rejects.toThrow(
      'does not match the committed migration',
    );
    await run(urlFor(SCRATCH), async (sql) => {
      expect([
        ...(await sql`select id, hash, created_at::text from drizzle.__drizzle_migrations order by id`),
      ]).toEqual(before.ledger);
      expect([...(await sql`select to_jsonb(issue) as payload from issue order by id`)]).toEqual(
        before.issues,
      );
    });
  }, 60_000);

  it('fails promptly when another database release holds the advisory lock', async () => {
    await resetScratch();
    const lockKey = 4_611_358_438_132_153;
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`select pg_advisory_lock(${lockKey})`;
      try {
        await expect(releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).rejects.toThrow(
          'Another database release is already running',
        );
      } finally {
        await sql`select pg_advisory_unlock(${lockKey})`;
      }
    });
  }, 60_000);

  it('refuses to baseline a partial legacy schema', async () => {
    await resetScratch();
    await run(
      urlFor(SCRATCH),
      (sql) => sql`
      create table organization (id text primary key, name text not null)
    `,
    );

    await expect(releaseDatabase(urlFor(SCRATCH), MIGRATIONS)).rejects.toThrow(
      'Apply the required catchup scripts',
    );
    const [ledger] = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ exists: boolean }[]>`
        select exists (
          select 1 from information_schema.tables
          where table_schema = 'drizzle' and table_name = '__drizzle_migrations'
        ) as exists
      `,
    );
    expect(ledger?.exists).toBe(false);
  }, 60_000);

  it('migrates an empty database and is idempotent', async () => {
    await resetScratch();

    const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const [issue] = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ exists: boolean }[]>`
        select exists (
          select 1 from information_schema.tables
          where table_schema = 'public' and table_name = 'issue'
        ) as exists
      `,
    );

    expect(first.mode).toBe('migrated');
    expect(second.mode).toBe('current');
    expect(issue?.exists).toBe(true);
  }, 60_000);

  it('repairs an empty legacy ledger without replaying migrations', async () => {
    await resetScratch();
    await migrateScratch();
    await run(urlFor(SCRATCH), (sql) => sql`truncate drizzle.__drizzle_migrations`);

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const [ledger] = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ count: number }[]>`
        select count(*)::integer as count from drizzle.__drizzle_migrations
      `,
    );

    expect(result).toEqual({ mode: 'baselined', applied: 0, total: migrations.length });
    expect(ledger?.count).toBe(migrations.length);
  }, 60_000);

  it('repairs a catalog-complete ledger prefix without replaying the pending migration', async () => {
    await resetScratch();
    await migrateScratch();
    await run(
      urlFor(SCRATCH),
      (sql) => sql`
        delete from drizzle.__drizzle_migrations
        where created_at = (select max(created_at) from drizzle.__drizzle_migrations)
      `,
    );

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const [ledger] = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ count: number }[]>`
        select count(*)::integer as count from drizzle.__drizzle_migrations
      `,
    );

    expect(result).toEqual({ mode: 'baselined', applied: 0, total: migrations.length });
    expect(ledger?.count).toBe(migrations.length);
  }, 60_000);

  it('removes only the retired grant index when baselining or repairing catalog-complete ledgers', async () => {
    for (const ledger of ['missing', 'prefix', 'current'] as const) {
      await resetScratch();
      await migrateScratch();
      const before = await run(urlFor(SCRATCH), async (sql) => {
        await sql`create unique index mcp_grant_client_user_unique on mcp_grant (client_id, user_id)`;
        await sql`create index release_grant_extra_idx on mcp_grant (organization_id)`;
        await sql`insert into "user" (id, name, email, handle) values ('contract-owner', 'Owner', 'contract@example.com', 'contract-owner')`;
        await sql`insert into organization (id, name, slug) values ('contract-org', 'Workspace', 'contract-org')`;
        await sql`
          insert into oauth_application (id, name, client_id, redirect_urls, type)
          values ('contract-app', 'Client', 'contract-client', 'https://example.com/callback', 'public')
        `;
        await sql`
          insert into mcp_grant (id, client_id, user_id, organization_id, scopes)
          values ('contract-grant', 'contract-client', 'contract-owner', 'contract-org', 'orbit.read orbit.write')
        `;
        await sql`
          insert into oauth_access_token (
            id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at, client_id, user_id, scopes
          ) values ('contract-token', 'old-access', 'old-refresh', now() + interval '1 day', now() + interval '30 days',
            'contract-client', 'contract-owner', 'orbit.read orbit.write')
        `;
        if (ledger === 'missing') await sql`drop schema drizzle cascade`;
        if (ledger === 'prefix') {
          await sql`delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)`;
        }
        return [
          ...(await sql`select to_jsonb(mcp_grant) as payload from mcp_grant union all select to_jsonb(oauth_access_token) from oauth_access_token`),
        ];
      });
      const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(first.mode).toBe(ledger === 'current' ? 'current' : 'baselined');
      const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(second.mode).toBe('current');
      await run(urlFor(SCRATCH), async (sql) => {
        const [indexes] = await sql`
          select to_regclass('mcp_grant_client_user_unique') as retired,
            to_regclass('mcp_grant_legacy_unique') as legacy,
            to_regclass('mcp_grant_active_agent_unique') as bound,
            to_regclass('release_grant_extra_idx') as unrelated
        `;
        expect(indexes).toMatchObject({
          retired: null,
          legacy: 'mcp_grant_legacy_unique',
          bound: 'mcp_grant_active_agent_unique',
          unrelated: 'release_grant_extra_idx',
        });
        const after =
          await sql`select to_jsonb(mcp_grant) as payload from mcp_grant union all select to_jsonb(oauth_access_token) from oauth_access_token`;
        expect([...after]).toEqual(before);
      });
    }
  }, 60_000);

  for (const ledger of ['missing', 'prefix', 'current'] as const) {
    it(`keeps an MCP token after its login is deleted when the ledger is ${ledger}`, async () => {
      await resetScratch();
      await migrateScratch();
      const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
      const dropsSession = migrations.find((migration) =>
        migration.sql.some((statement) =>
          statement.includes('DROP CONSTRAINT "oauth_access_token_session_id_session_id_fk"'),
        ),
      );
      if (dropsSession === undefined) throw new Error('The session migration is missing.');
      await run(urlFor(SCRATCH), async (sql) => {
        await sql`
          alter table oauth_access_token add constraint oauth_access_token_session_id_session_id_fk
            foreign key (session_id) references session (id) on delete cascade
        `;
        await sql`insert into "user" (id, name, email, handle) values ('session-owner', 'Owner', 'session@example.com', 'session-owner')`;
        await sql`
          insert into session (id, token, user_id, expires_at, updated_at)
          values ('ended-login', 'ended-login-token', 'session-owner', now() + interval '7 days', now())
        `;
        await sql`
          insert into oauth_application (id, name, client_id, redirect_urls, type)
          values ('session-app', 'Client', 'session-client', 'https://example.com/callback', 'public')
        `;
        await sql`
          insert into oauth_access_token (
            id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at, client_id, user_id, session_id, scopes
          ) values ('session-token', 'access', 'refresh', now() + interval '1 hour', now() + interval '90 days',
            'session-client', 'session-owner', 'ended-login', 'orbit.read offline_access')
        `;
        if (ledger === 'missing') await sql`drop schema drizzle cascade`;
        if (ledger === 'prefix') {
          await sql`
            delete from drizzle.__drizzle_migrations
            where created_at >= ${dropsSession.folderMillis}
          `;
        }
      });

      const first = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(first.mode).toBe(ledger === 'current' ? 'current' : 'baselined');
      const tokens = await run(urlFor(SCRATCH), async (sql) => {
        await sql`delete from session where id = 'ended-login'`;
        return [...(await sql`select id, session_id from oauth_access_token`)];
      });
      expect(tokens).toEqual([{ id: 'session-token', session_id: 'ended-login' }]);

      const second = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
      expect(second.mode).toBe('current');
    }, 60_000);
  }

  it('runs a pending table-drop migration instead of baselining it away', async () => {
    await resetScratch();
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS });
    const dropIndex = migrations.findIndex((migration) =>
      migration.sql.some((statement) => statement.includes('DROP TABLE "module"')),
    );
    expect(dropIndex).toBeGreaterThan(0);
    await run(urlFor(SCRATCH), async (sql) => {
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
      for (const migration of migrations.slice(0, dropIndex)) {
        for (const statement of migration.sql) await sql.unsafe(statement);
        await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`;
      }
    });

    const before = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ table_name: string }[]>`
        select table_name from information_schema.tables
        where table_schema = 'public'
          and table_name in ('module', 'module_issue', 'module_link', 'module_member')
        order by table_name
      `,
    );
    expect([...before]).toHaveLength(4);

    const result = await releaseDatabase(urlFor(SCRATCH), MIGRATIONS);
    const remaining = await run(
      urlFor(SCRATCH),
      (sql) => sql<{ table_name: string }[]>`
        select table_name from information_schema.tables
        where table_schema = 'public'
          and table_name in ('module', 'module_issue', 'module_link', 'module_member')
        order by table_name
      `,
    );
    const ledger = await run(
      urlFor(SCRATCH),
      (sql) => sql`select hash from drizzle.__drizzle_migrations order by created_at`,
    );

    expect(result.mode).toBe('migrated');
    expect(result.applied).toBe(migrations.length - dropIndex);
    expect([...remaining]).toEqual([]);
    expect(ledger.map((row) => row['hash'])).toEqual(migrations.map((migration) => migration.hash));
  }, 60_000);
});
