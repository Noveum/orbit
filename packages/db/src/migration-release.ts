import { fileURLToPath } from 'node:url';
import { type MigrationMeta, readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import migrationJournal from '../drizzle/meta/_journal.json';
import {
  type Catalog,
  catalogDriftBetween,
  type Drift,
  expectedCatalog,
  isBehind,
  liveCatalog,
  needsCatchup,
} from './check-drift.ts';
import * as schema from './schema/index.ts';
import { databaseTlsOptions } from './tls-policy.ts';

interface LedgerRow {
  readonly hash: string;
  readonly created_at: string;
}

export interface ReleaseResult {
  readonly mode: 'baselined' | 'migrated' | 'current';
  readonly applied: number;
  readonly total: number;
}

const LOCK_KEY = 4_611_358_438_132_153;
const HUMAN_ACTOR_MIGRATION = 1791120831827;
const AUTH_PROVIDER_CLIENT_MIGRATION = migrationJournal.entries.find((entry) =>
  /^\d+_auth_provider_clients$/.test(entry.tag),
)?.when;
const RECONCILED_LEGACY_DATA_MIGRATIONS = new Set([
  1786217938315,
  1786623194883,
  1788083189965,
  1788724695589,
  1788724695585,
  1789603762953,
  HUMAN_ACTOR_MIGRATION,
]);
const NOTIFICATION_AUDIT_MIGRATION = 1788724695590;
const NOTIFICATION_AUDIT_ARTIFACTS = [
  {
    functionName: 'validate_notification_deduplicated_target',
    triggerName: 'notification_deduplicated_target_trigger',
    tableName: 'notification',
  },
  {
    functionName: 'validate_notification_delivery_deduplicated_target',
    triggerName: 'notification_delivery_deduplicated_target_trigger',
    tableName: 'notification_delivery',
  },
] as const;

function containsDataChange(migration: MigrationMeta): boolean {
  return migration.sql.some((statement) =>
    /^\s*(?:call|copy|delete|do|insert|merge|truncate|update|with)\b/iu.test(statement),
  );
}

function verifyLegacyDataReconciliation(migrations: readonly MigrationMeta[]): void {
  const missing = migrations.filter(
    (migration) =>
      containsDataChange(migration) &&
      !RECONCILED_LEGACY_DATA_MIGRATIONS.has(migration.folderMillis) &&
      migration.folderMillis !== AUTH_PROVIDER_CLIENT_MIGRATION,
  );
  if (missing.length > 0) {
    throw new Error(
      `Legacy baseline has no reconciliation for data migration ${missing[0]?.folderMillis}.`,
    );
  }
}

function artifactStatement(migration: MigrationMeta, prefix: string): string {
  const statements = migration.sql.filter((statement) => statement.trimStart().startsWith(prefix));
  if (statements.length !== 1) {
    throw new Error(`Migration ${migration.folderMillis} has an invalid ${prefix} artifact.`);
  }
  const statement = statements[0];
  if (statement === undefined) {
    throw new Error(`Migration ${migration.folderMillis} has no ${prefix} artifact.`);
  }
  return statement;
}

interface HumanActorArtifacts {
  readonly functionStatement: string;
  readonly functionBody: string;
  readonly triggerStatement: string;
  readonly updateColumns: readonly string[];
}

function humanActorArtifacts(
  migrations: readonly MigrationMeta[],
): HumanActorArtifacts | undefined {
  const statements = migrations.flatMap((migration) => migration.sql);
  const functionStatement = statements.findLast((statement) =>
    /^\s*CREATE (?:OR REPLACE )?FUNCTION sync_issue_human_actors\(\)/u.test(statement),
  );
  const triggerStatement = statements.findLast((statement) =>
    statement.trimStart().startsWith('CREATE TRIGGER issue_human_actor_compat_trigger'),
  );
  if (functionStatement === undefined && triggerStatement === undefined) return undefined;
  const functionBody = /AS \$\$([\s\S]*)\$\$;/u.exec(functionStatement ?? '')?.[1];
  const updateColumns = /UPDATE OF ([\s\S]*?) ON /u
    .exec(triggerStatement ?? '')?.[1]
    ?.split(',')
    .map((column) => column.trim())
    .sort();
  if (
    functionStatement === undefined ||
    functionBody === undefined ||
    triggerStatement === undefined ||
    updateColumns === undefined
  ) {
    throw new Error('Human actor compatibility migrations have invalid artifacts.');
  }
  return { functionStatement, functionBody, triggerStatement, updateColumns };
}

async function humanActorArtifactsAreValid(
  sql: postgres.TransactionSql,
  artifacts: HumanActorArtifacts,
): Promise<boolean> {
  const [artifact] = await sql<{ valid: boolean }[]>`
    select exists (
      select 1
      from pg_trigger trigger
      inner join pg_class relation on relation.oid = trigger.tgrelid
      inner join pg_namespace relation_namespace on relation_namespace.oid = relation.relnamespace
      inner join pg_proc procedure on procedure.oid = trigger.tgfoid
      inner join pg_namespace procedure_namespace on procedure_namespace.oid = procedure.pronamespace
      where relation_namespace.nspname = 'public'
        and relation.relname = 'issue'
        and procedure_namespace.nspname = 'public'
        and procedure.proname = 'sync_issue_human_actors'
        and procedure.pronargs = 0
        and procedure.prorettype = 'pg_catalog.trigger'::regtype
        and procedure.prosrc = ${artifacts.functionBody}
        and trigger.tgname = 'issue_human_actor_compat_trigger'
        and trigger.tgenabled = 'O'
        and trigger.tgtype = 23
        and trigger.tgconstraint = 0
        and (
          select array_agg(attribute.attname::text order by attribute.attname)
          from unnest(trigger.tgattr) as trigger_column(number)
          inner join pg_attribute attribute
            on attribute.attrelid = relation.oid and attribute.attnum = trigger_column.number
        ) = ${[...artifacts.updateColumns]}::text[]
        and trigger.tgqual is null
        and trigger.tgnargs = 0
    ) as valid
  `;
  return artifact?.valid === true;
}

async function reconcileHumanActorArtifacts(
  sql: postgres.TransactionSql,
  artifacts: HumanActorArtifacts,
): Promise<void> {
  await sql.unsafe(
    artifacts.functionStatement.replace('CREATE FUNCTION ', 'CREATE OR REPLACE FUNCTION '),
  );
  await sql`drop trigger if exists issue_human_actor_compat_trigger on issue`;
  await sql.unsafe(artifacts.triggerStatement);
  if (!(await humanActorArtifactsAreValid(sql, artifacts))) {
    throw new Error('Human actor compatibility reconciliation did not produce valid artifacts.');
  }
}

async function reconcileHumanActorBaseline(
  sql: postgres.TransactionSql,
  migrations: readonly MigrationMeta[],
  pendingMigrations: readonly MigrationMeta[],
): Promise<void> {
  const migration = migrations.find((entry) => entry.folderMillis === HUMAN_ACTOR_MIGRATION);
  const artifacts = humanActorArtifacts(migrations);
  if (migration === undefined || artifacts === undefined) return;
  const artifactsWereValid = await humanActorArtifactsAreValid(sql, artifacts);
  await reconcileHumanActorArtifacts(sql, artifacts);
  if (pendingMigrations.includes(migration)) {
    if (artifacts.updateColumns.includes('assignee_agent_id')) {
      await reconcileHumanActorMirrors(sql);
    } else {
      await sql.unsafe(artifactStatement(migration, 'UPDATE "issue"'));
    }
  } else if (!artifactsWereValid) {
    await reconcileHumanActorMirrors(sql);
  }
}

async function reconcileHumanActorMirrors(sql: postgres.TransactionSql): Promise<void> {
  await sql`alter table issue disable trigger issue_human_actor_compat_trigger`;
  await sql`
    update issue
    set creator_user_id = case when creator_agent_id is null then creator_id else creator_user_id end,
      assignee_user_id = case when assignee_agent_id is null then assignee_id else assignee_user_id end
    where (creator_agent_id is null and creator_user_id is distinct from creator_id)
      or (assignee_agent_id is null and assignee_user_id is distinct from assignee_id)
  `;
  await sql`alter table issue enable trigger issue_human_actor_compat_trigger`;
}

async function reconcileNotificationAuditArtifacts(
  sql: postgres.TransactionSql,
  migration: MigrationMeta,
): Promise<void> {
  for (const artifact of NOTIFICATION_AUDIT_ARTIFACTS) {
    const functionStatement = artifactStatement(
      migration,
      `CREATE FUNCTION ${artifact.functionName}()`,
    );
    const triggerStatement = artifactStatement(
      migration,
      `CREATE CONSTRAINT TRIGGER ${artifact.triggerName}`,
    );
    await sql.unsafe(functionStatement.replace('CREATE FUNCTION ', 'CREATE OR REPLACE FUNCTION '));
    await sql.unsafe(`drop trigger if exists "${artifact.triggerName}" on "${artifact.tableName}"`);
    await sql.unsafe(triggerStatement);
  }

  const artifacts = await sql<
    {
      trigger_name: string;
      table_name: string;
      function_name: string;
      valid: boolean;
    }[]
  >`
    select
      trigger.tgname as trigger_name,
      relation.relname as table_name,
      procedure.proname as function_name,
      trigger.tgdeferrable
        and trigger.tginitdeferred
        and trigger.tgenabled = 'O'
        and trigger.tgconstraint <> 0
        and trigger.tgtype = 21 as valid
    from pg_trigger trigger
    inner join pg_class relation on relation.oid = trigger.tgrelid
    inner join pg_namespace relation_namespace on relation_namespace.oid = relation.relnamespace
    inner join pg_proc procedure on procedure.oid = trigger.tgfoid
    inner join pg_namespace procedure_namespace on procedure_namespace.oid = procedure.pronamespace
    where relation_namespace.nspname = 'public'
      and procedure_namespace.nspname = 'public'
      and trigger.tgname in (
        'notification_deduplicated_target_trigger',
        'notification_delivery_deduplicated_target_trigger'
      )
  `;
  const valid = NOTIFICATION_AUDIT_ARTIFACTS.every((expected) =>
    artifacts.some(
      (artifact) =>
        artifact.trigger_name === expected.triggerName &&
        artifact.table_name === expected.tableName &&
        artifact.function_name === expected.functionName &&
        artifact.valid,
    ),
  );
  if (!valid || artifacts.length !== NOTIFICATION_AUDIT_ARTIFACTS.length) {
    throw new Error('Notification audit trigger reconciliation did not produce valid artifacts.');
  }
}

async function ledgerExists(sql: postgres.Sql): Promise<boolean> {
  const [row] = await sql<{ exists: boolean }[]>`
    select exists (
      select 1 from information_schema.tables
      where table_schema = 'drizzle' and table_name = '__drizzle_migrations'
    ) as exists
  `;
  return row?.exists ?? false;
}

async function ledgerRows(sql: postgres.Sql): Promise<LedgerRow[]> {
  if (!(await ledgerExists(sql))) return [];
  return await sql<LedgerRow[]>`
    select hash, created_at::text as created_at
    from drizzle.__drizzle_migrations
    order by created_at, id
  `;
}

function verifyLedger(rows: readonly LedgerRow[], migrations: readonly MigrationMeta[]): number {
  if (rows.length > migrations.length) {
    throw new Error('The database migration ledger is ahead of this checkout.');
  }
  for (const [index, row] of rows.entries()) {
    const migration = migrations[index];
    if (migration === undefined || row.created_at !== String(migration.folderMillis)) {
      throw new Error('The database migration ledger is not a contiguous prefix of this checkout.');
    }
    if (row.hash !== migration.hash) {
      throw new Error(
        `Migration ${row.created_at} does not match the committed migration. Applied migration files are immutable.`,
      );
    }
  }
  return migrations.length - rows.length;
}

async function reconcileNotificationAuditReplacements(
  tx: postgres.TransactionSql,
  migrations: readonly MigrationMeta[],
): Promise<void> {
  for (const migration of migrations) {
    for (const statement of migration.sql) {
      if (statement.trimStart().startsWith('CREATE OR REPLACE FUNCTION validate_notification_')) {
        await tx.unsafe(statement);
      }
    }
  }
}

async function reconcileNotificationChecks(
  tx: postgres.TransactionSql,
  migrations: readonly MigrationMeta[],
): Promise<void> {
  const checks = new Map<string, { table: string; name: string; statement: string }>();
  for (const migration of migrations) {
    for (const statement of migration.sql) {
      const match =
        /^\s*ALTER TABLE "(notification_delivery|webhook_delivery)" ADD CONSTRAINT "(notification_delivery_owner_shape_check|webhook_delivery_processing_claim_check)" CHECK\b/u.exec(
          statement,
        );
      if (match?.[1] !== undefined && match[2] !== undefined) {
        checks.set(match[2], { table: match[1], name: match[2], statement });
      }
    }
  }
  for (const check of checks.values()) {
    await tx.unsafe(`alter table "${check.table}" drop constraint if exists "${check.name}"`);
    await tx.unsafe(check.statement);
  }
}

async function reconcileAuthProviderClients(
  tx: postgres.TransactionSql,
  pendingMigrations: readonly MigrationMeta[],
): Promise<void> {
  const authClients = pendingMigrations.find(
    (migration) => migration.folderMillis === AUTH_PROVIDER_CLIENT_MIGRATION,
  );
  if (authClients !== undefined)
    for (const statement of authClients.sql) await tx.unsafe(statement);
}

async function baselineLedger(
  sql: postgres.Sql,
  migrations: readonly MigrationMeta[],
  appliedCount = 0,
): Promise<void> {
  const pendingMigrations = migrations.slice(appliedCount);
  verifyLegacyDataReconciliation(pendingMigrations);
  await sql.begin(async (tx) => {
    await reconcileAuthProviderClients(tx, pendingMigrations);
    await reconcileMcpGrantContract(tx, migrations);
    await reconcileHumanActorBaseline(tx, migrations, pendingMigrations);
    const notificationAuditMigration = migrations.find(
      (migration) => migration.folderMillis === NOTIFICATION_AUDIT_MIGRATION,
    );
    if (notificationAuditMigration !== undefined) {
      await reconcileNotificationAuditArtifacts(tx, notificationAuditMigration);
    }
    await reconcileNotificationAuditReplacements(tx, migrations);
    await reconcileNotificationChecks(tx, migrations);
    if (pendingMigrations.some((migration) => migration.folderMillis === 1786217938315)) {
      await tx`
        update attachment
        set upload_expires_at = created_at + interval '900 seconds'
      `;
    }
    if (pendingMigrations.some((migration) => migration.folderMillis === 1786623194883)) {
      const [cycleNumbering] = await tx<{ mismatched: boolean }[]>`
        with expected as (
          select
            id,
            row_number() over (
              partition by organization_id
              order by starts_at, created_at, id
            ) as number
          from cycle
        )
        select exists (
          select 1
          from cycle
          inner join expected on expected.id = cycle.id
          where cycle.number is distinct from expected.number
        ) as mismatched
      `;
      if (cycleNumbering?.mismatched === true) {
        throw new Error(
          'The historical cycle numbering backfill is missing. Apply the required catchup script before baselining.',
        );
      }
    }
    if (pendingMigrations.some((migration) => migration.folderMillis === 1788724695589)) {
      await tx`
        insert into github_check_head_reconciliation (
          id,
          organization_id,
          repository_sync_id,
          head_sha,
          status,
          job_version,
          context_generation,
          trigger_kind,
          trigger_identity,
          attempts,
          available_at,
          rerun_required,
          created_at,
          updated_at
        )
        select
          'ghr_bootstrap_' || md5(organization_id || ':' || repository_sync_id || ':' || head_sha),
          organization_id,
          repository_sync_id,
          head_sha,
          'pending',
          1,
          0,
          'migration_bootstrap',
          '0021_mixed_dust',
          0,
          now(),
          false,
          now(),
          now()
        from (
          select organization_id, repository_sync_id, lower(head_sha) as head_sha
          from github_pull_request
          where state in ('draft', 'open', 'approved', 'changes_requested')
            and merged = false
            and head_sha ~ '^[0-9A-Fa-f]{40}$'
          group by organization_id, repository_sync_id, lower(head_sha)
        ) current_heads
        on conflict (organization_id, repository_sync_id, head_sha) do nothing
      `;
    }
    if (pendingMigrations.some((migration) => migration.folderMillis === 1788724695585)) {
      await tx`
        update project
        set health = 'no_update'
        where health not in ('on_track', 'at_risk', 'off_track', 'no_update')
      `;
      await tx`
        update project_update
        set health = 'no_update'
        where health not in ('on_track', 'at_risk', 'off_track', 'no_update')
      `;
      await tx`
        do $$
        begin
          if not exists (
            select 1 from pg_constraint where conname = 'project_health_check'
          ) then
            alter table project add constraint project_health_check check (health in ('on_track', 'at_risk', 'off_track', 'no_update'));
          end if;
          if not exists (
            select 1 from pg_constraint where conname = 'project_update_health_check'
          ) then
            alter table project_update add constraint project_update_health_check check (health in ('on_track', 'at_risk', 'off_track', 'no_update'));
          end if;
        end $$;
      `;
    }
    if (pendingMigrations.some((migration) => migration.folderMillis === 1789603762953)) {
      await tx`
        update doc
        set publish_token =
          replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
        where visibility in ('workspace', 'members')
          and (publish_token is null or publish_token = '')
      `;
    }
    await tx`create schema if not exists drizzle`;
    await tx`
      create table if not exists drizzle.__drizzle_migrations (
        id serial primary key,
        hash text not null,
        created_at bigint
      )
    `;
    for (const migration of pendingMigrations) {
      await tx`
        insert into drizzle.__drizzle_migrations (hash, created_at)
        values (${migration.hash}, ${migration.folderMillis})
      `;
    }
  });
}

function mcpGrantContractDropStatement(migrations: readonly MigrationMeta[]): string | undefined {
  return migrations
    .flatMap((migration) => migration.sql)
    .find((statement) =>
      /^\s*drop\s+index\s+if\s+exists\s+"mcp_grant_client_user_unique"\s*;?\s*$/iu.test(statement),
    );
}

async function reconcileMcpGrantContract(
  tx: postgres.TransactionSql,
  migrations: readonly MigrationMeta[],
): Promise<void> {
  const statement = mcpGrantContractDropStatement(migrations);
  if (statement === undefined) return;
  const [index] = await tx<{ present: boolean }[]>`
    select to_regclass('public.mcp_grant_client_user_unique') is not null as present
  `;
  if (index?.present === true) await tx.unsafe(statement);
}

function mcpTokenSessionDropStatement(migrations: readonly MigrationMeta[]): string | undefined {
  return migrations
    .flatMap((migration) => migration.sql)
    .find((statement) =>
      /^\s*alter\s+table\s+"oauth_access_token"\s+drop\s+constraint\s+"oauth_access_token_session_id_session_id_fk"\s*;?\s*$/iu.test(
        statement,
      ),
    );
}

async function reconcileMcpTokenSession(
  tx: postgres.TransactionSql,
  migrations: readonly MigrationMeta[],
): Promise<void> {
  const statement = mcpTokenSessionDropStatement(migrations);
  if (statement === undefined) return;
  const [constraint] = await tx<{ present: boolean }[]>`
    select exists (
      select 1 from pg_constraint
      where conname = 'oauth_access_token_session_id_session_id_fk'
        and conrelid = to_regclass('public.oauth_access_token')
    ) as present
  `;
  if (constraint?.present === true) await tx.unsafe(statement);
}

function declaredTableCount(live: Awaited<ReturnType<typeof liveCatalog>>): number {
  const expectedNames = new Set(expectedCatalog(schema).tables.map((table) => table.name));
  return live.tables.filter((table) => expectedNames.has(table.name)).length;
}

function pendingMigrationsProvideChecks(
  migrations: readonly MigrationMeta[],
  drift: Drift,
): boolean {
  const targets = [
    ...drift.missingCheckConstraints.map((entry) => ({ table: entry.table, name: entry.check })),
    ...drift.checkConstraintMismatches.map((entry) => ({ table: entry.table, name: entry.name })),
  ];
  if (targets.length === 0) return false;
  return targets.some(({ table, name }) =>
    migrations.some((migration) =>
      migration.sql.some(
        (statement) =>
          statement.includes(`ALTER TABLE "${table}" `) &&
          statement.includes(`ADD CONSTRAINT "${name}" CHECK`),
      ),
    ),
  );
}

const DROP_TABLE_STATEMENT = /^\s*drop\s+table\s+(?:if\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/iu;

function pendingMigrationsDropLiveTables(
  migrations: readonly MigrationMeta[],
  live: Catalog,
): boolean {
  const liveTables = new Set(live.tables.map((table) => table.name));
  return migrations.some((migration) =>
    migration.sql.some((statement) => {
      const match = DROP_TABLE_STATEMENT.exec(statement);
      return match?.[1] !== undefined && liveTables.has(match[1].toLowerCase());
    }),
  );
}

export async function releaseDatabase(
  url: string,
  migrationsFolder: string,
): Promise<ReleaseResult> {
  const sql = postgres(url, {
    max: 1,
    prepare: false,
    idle_timeout: 10,
    ...databaseTlsOptions(url),
  });
  const migrations = readMigrationFiles({ migrationsFolder });
  let locked = false;
  try {
    const [lock] = await sql<{ acquired: boolean }[]>`
      select pg_try_advisory_lock(${LOCK_KEY}) as acquired
    `;
    if (lock?.acquired !== true) {
      throw new Error('Another database release is already running. Retry after it finishes.');
    }
    locked = true;
    await sql`create extension if not exists pg_trgm`;
    const hadLedger = await ledgerExists(sql);
    const existingRows = await ledgerRows(sql);
    const before = await liveCatalog(url);
    const beforeDrift = catalogDriftBetween(expectedCatalog(schema), before);
    let mode: ReleaseResult['mode'] = 'current';
    let applied = 0;

    if ((!hadLedger || existingRows.length === 0) && declaredTableCount(before) > 0) {
      if (needsCatchup(beforeDrift)) {
        throw new Error(
          'This legacy database is not compatible with the current schema. Apply the required catchup scripts, verify drift, and run db:release again.',
        );
      }
      await baselineLedger(sql, migrations);
      mode = 'baselined';
    }

    const rows = await ledgerRows(sql);
    const pending = verifyLedger(rows, migrations);
    if (pending > 0) {
      const pendingMigrations = migrations.slice(rows.length);
      if (
        needsCatchup(beforeDrift) ||
        pendingMigrationsProvideChecks(pendingMigrations, beforeDrift) ||
        pendingMigrationsDropLiveTables(pendingMigrations, before)
      ) {
        await migrate(drizzle({ client: sql }), { migrationsFolder });
        applied = pending;
        mode = 'migrated';
      } else {
        await baselineLedger(sql, migrations, rows.length);
        mode = 'baselined';
      }
    }

    const finalRows = await ledgerRows(sql);
    verifyLedger(finalRows, migrations);
    const actorArtifacts = humanActorArtifacts(migrations);
    await sql.begin(async (tx) => {
      await reconcileMcpGrantContract(tx, migrations);
      await reconcileMcpTokenSession(tx, migrations);
      if (
        actorArtifacts !== undefined &&
        !(await humanActorArtifactsAreValid(tx, actorArtifacts))
      ) {
        await reconcileHumanActorArtifacts(tx, actorArtifacts);
        await reconcileHumanActorMirrors(tx);
      }
    });
    const catalog = await liveCatalog(url);
    if (
      mcpGrantContractDropStatement(migrations) !== undefined &&
      catalog.tables.some((table) =>
        table.indexes.some((index) => index.name === 'mcp_grant_client_user_unique'),
      )
    ) {
      throw new Error('The MCP grant contract still contains the retired global unique index.');
    }
    const drift = catalogDriftBetween(expectedCatalog(schema), catalog);
    if (isBehind(drift)) {
      throw new Error(
        'Migrations completed, but the database is still incompatible with the schema.',
      );
    }

    return { mode, applied, total: migrations.length };
  } finally {
    if (locked) {
      await sql`select pg_advisory_unlock(${LOCK_KEY})`.catch(() => undefined);
    }
    await sql.end({ timeout: 10 });
  }
}

if (import.meta.main) {
  const url = process.env['DIRECT_URL'] ?? process.env['DATABASE_URL'];
  if (url === undefined || url.length === 0) {
    process.stderr.write('Set DIRECT_URL or DATABASE_URL to the target database.\n');
    process.exit(2);
  }
  const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
  const result = await releaseDatabase(url, migrationsFolder);
  process.stdout.write(
    `Database release ${result.mode}. ${result.applied} migration(s) applied, ${result.total} migration(s) recorded.\n`,
  );
}
