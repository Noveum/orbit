import {
  and,
  asc,
  count,
  db,
  desc,
  eq,
  inArray,
  isNull,
  notExists,
  or,
  schema,
  sql,
  type Transaction,
} from '@orbit/db';
import { reconcileWatchedRepositories } from '@orbit/services/github';
import {
  lockNotificationSubjectAccess,
  projectConversationKey,
} from '@orbit/services/notifications';
import { conflict, notFound } from '@orbit/shared/errors';
import type { SyncAction } from '@orbit/shared/events';
import { scopes } from '@orbit/shared/events';
import type { Principal } from '@orbit/shared/policy';
import { assertCan, assertInTeam, teamScope } from '@orbit/shared/policy';
import { shiftCalendarDate, slugify, truncate } from '@orbit/shared/utils';
import {
  projectCreateSchema,
  projectDuplicateSchema,
  projectUpdatePostSchema,
  projectUpdateSchema,
} from '@orbit/shared/validators';
import type { SQL } from 'drizzle-orm';
import { principalActor } from '../activity/activity-service.ts';
import { type Executor, newId, requireRow, toDateString } from '../internal.ts';
import { NOTIFICATION_BODY_LIMIT, notifyRecipients } from '../notifications/notify.ts';
import { buildSyncAction } from '../realtime/publisher.ts';
import { nextSyncId } from '../sync/sync-id.ts';
import { createIssue, type IssueRow } from './issue-service.ts';
import { labelIdsByIssue } from './label-service.ts';
import { createMilestone } from './milestone-service.ts';
import { reviewerIdsByIssue } from './reviewer-service.ts';

export type ProjectRow = typeof schema.project.$inferSelect;
export type ProjectUpdateRow = typeof schema.projectUpdate.$inferSelect;

export async function projectTeamIds(executor: Executor, projectId: string): Promise<string[]> {
  const rows = await executor
    .select({ teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, projectId));
  return rows.map((row) => row.teamId);
}

export function projectReachScopes(
  organizationId: string,
  projectId: string,
  teamIds: readonly string[],
): string[] {
  if (teamIds.length === 0) {
    return [scopes.organization(organizationId), scopes.project(projectId)];
  }
  return [scopes.project(projectId), ...teamIds.map((teamId) => scopes.team(teamId))];
}

async function projectScopes(
  executor: Executor,
  row: Pick<ProjectRow, 'id' | 'organizationId'>,
): Promise<string[]> {
  return projectReachScopes(row.organizationId, row.id, await projectTeamIds(executor, row.id));
}

async function allocateProjectSlug(
  executor: Executor,
  organizationId: string,
  name: string,
): Promise<string> {
  const base = slugify(name) || 'project';
  const taken = await executor
    .select({ slug: schema.project.slug })
    .from(schema.project)
    .where(eq(schema.project.organizationId, organizationId));
  const used = new Set(taken.map((row) => row.slug));
  if (!used.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw conflict('Could not allocate a project address.');
}

async function assertTeamsInOrganization(
  executor: Executor,
  organizationId: string,
  teamIds: readonly string[],
): Promise<void> {
  if (teamIds.length === 0) return;
  const found = await executor
    .select({ id: schema.team.id })
    .from(schema.team)
    .where(
      and(
        eq(schema.team.organizationId, organizationId),
        inArray(schema.team.id, [...new Set(teamIds)]),
      ),
    );
  if (found.length !== new Set(teamIds).size) {
    throw notFound('Some of those teams do not exist in this workspace.');
  }
}

async function assertProjectInOrganization(
  executor: Executor,
  organizationId: string,
  projectId: string,
): Promise<void> {
  const [row] = await executor
    .select({ id: schema.project.id })
    .from(schema.project)
    .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, organizationId)))
    .limit(1);
  requireRow(row, 'That project does not exist.');
}

export function visibleProjectFilter(principal: Principal): SQL {
  if (principal.role === 'admin') return sql`true`;
  const owned = db
    .select({ projectId: schema.projectTeam.projectId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, schema.project.id));
  const mine = db
    .select({ projectId: schema.projectTeam.projectId })
    .from(schema.projectTeam)
    .where(
      and(
        eq(schema.projectTeam.projectId, schema.project.id),
        principal.teamIds.length === 0
          ? sql`false`
          : inArray(schema.projectTeam.teamId, [...principal.teamIds]),
      ),
    );
  return sql`(not exists ${owned} or exists ${mine})`;
}

export async function assertProjectVisible(
  executor: Executor,
  principal: Principal,
  projectId: string,
): Promise<void> {
  await assertProjectInOrganization(executor, principal.organizationId, projectId);
  if (principal.role === 'admin') return;
  const teams = await executor
    .select({ teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, projectId));
  if (teams.length === 0) return;
  if (!teams.some((row) => principal.teamIds.includes(row.teamId))) {
    throw notFound('That project does not exist.');
  }
}

async function lockProjectForMutation(
  executor: Executor,
  principal: Principal,
  projectId: string,
): Promise<void> {
  const [row] = await executor
    .select({ id: schema.project.id })
    .from(schema.project)
    .where(
      and(
        eq(schema.project.id, projectId),
        eq(schema.project.organizationId, principal.organizationId),
      ),
    )
    .for('update')
    .limit(1);
  requireRow(row, 'That project does not exist.');
  await assertProjectVisible(executor, principal, projectId);
}

async function replaceProjectTeams(
  executor: Executor,
  projectId: string,
  teamIds: readonly string[],
): Promise<void> {
  await executor.delete(schema.projectTeam).where(eq(schema.projectTeam.projectId, projectId));
  if (teamIds.length === 0) return;
  await executor
    .insert(schema.projectTeam)
    .values([...new Set(teamIds)].map((teamId) => ({ id: newId(), projectId, teamId })))
    .onConflictDoNothing();
}

export async function createProject(
  principal: Principal,
  input: unknown,
  executor?: Transaction,
): Promise<{ project: ProjectRow; actions: SyncAction[] }> {
  assertCan(principal, 'project:manage');
  const parsed = projectCreateSchema.parse(input);

  const perform = async (tx: Transaction) => {
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    const slug = await allocateProjectSlug(tx, principal.organizationId, parsed.name);
    const [created] = await tx
      .insert(schema.project)
      .values({
        id: newId(),
        organizationId: principal.organizationId,
        name: parsed.name,
        slug,
        summary: parsed.summary,
        description: parsed.description,
        instructions: parsed.instructions,
        status: parsed.status,
        health: parsed.health,
        leadId: parsed.leadId,
        startDate: toDateString(parsed.startDate) ?? null,
        targetDate: toDateString(parsed.targetDate) ?? null,
        ...(parsed.icon === undefined ? {} : { icon: parsed.icon }),
        ...(parsed.color === undefined ? {} : { color: parsed.color }),
        syncId,
      })
      .returning();
    const project = requireRow(created, 'The project could not be created.');
    await assertTeamsInOrganization(tx, principal.organizationId, parsed.teamIds);
    await replaceProjectTeams(tx, project.id, parsed.teamIds);

    return {
      project,
      actions: [
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: await projectScopes(tx, project),
          action: 'insert',
          model: 'project',
          modelId: project.id,
          data: project,
          actor,
        }),
      ],
    };
  };

  if (executor !== undefined) {
    return await perform(executor);
  }
  return await db.transaction(perform);
}

function projectUpdateValues(
  parsed: ReturnType<typeof projectUpdateSchema.parse>,
): Partial<typeof schema.project.$inferInsert> {
  const values: Partial<typeof schema.project.$inferInsert> = { updatedAt: new Date() };
  if (parsed.name !== undefined) values.name = parsed.name;
  if (parsed.summary !== undefined) values.summary = parsed.summary;
  if (parsed.description !== undefined) values.description = parsed.description;
  if (parsed.instructions !== undefined) values.instructions = parsed.instructions;
  if (parsed.status !== undefined) values.status = parsed.status;
  if (parsed.health !== undefined) values.health = parsed.health;
  if (parsed.leadId !== undefined) values.leadId = parsed.leadId;
  if (parsed.startDate !== undefined) values.startDate = toDateString(parsed.startDate);
  if (parsed.targetDate !== undefined) values.targetDate = toDateString(parsed.targetDate);
  if (parsed.icon !== undefined) values.icon = parsed.icon;
  if (parsed.color !== undefined) values.color = parsed.color;
  return values;
}

function retiredProjectScopes(
  organizationId: string,
  previous: readonly string[],
  current: readonly string[],
): string[] {
  if (current.includes(scopes.organization(organizationId))) return [];
  const retained = new Set(current);
  return previous.filter((scope) => !(scope.startsWith('project:') || retained.has(scope)));
}

export async function updateProject(
  principal: Principal,
  projectId: string,
  input: unknown,
): Promise<{ project: ProjectRow; actions: SyncAction[] }> {
  assertCan(principal, 'project:manage');
  const parsed = projectUpdateSchema.parse(input);

  return await db.transaction(async (tx) => {
    await lockProjectForMutation(tx, principal, projectId);
    const previousReach =
      parsed.teamIds === undefined
        ? null
        : projectReachScopes(
            principal.organizationId,
            projectId,
            await projectTeamIds(tx, projectId),
          );
    const values = projectUpdateValues(parsed);
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    const [updated] = await tx
      .update(schema.project)
      .set({ ...values, syncId })
      .where(
        and(
          eq(schema.project.id, projectId),
          eq(schema.project.organizationId, principal.organizationId),
        ),
      )
      .returning();
    const project = requireRow(updated, 'That project does not exist.');
    if (parsed.teamIds !== undefined) {
      await assertTeamsInOrganization(tx, principal.organizationId, parsed.teamIds);
      await replaceProjectTeams(tx, projectId, parsed.teamIds);
    }
    const currentReach = await projectScopes(tx, project);
    const retiredReach =
      previousReach === null
        ? []
        : retiredProjectScopes(principal.organizationId, previousReach, currentReach);
    const action = buildSyncAction({
      syncId,
      organizationId: principal.organizationId,
      scopes: currentReach,
      action: 'update',
      model: 'project',
      modelId: project.id,
      data: project,
      actor,
    });

    return {
      project,
      actions:
        retiredReach.length === 0
          ? [action]
          : [
              action,
              buildSyncAction({
                syncId,
                organizationId: principal.organizationId,
                scopes: retiredReach,
                action: 'update',
                model: 'project',
                modelId: project.id,
                data: { id: project.id },
                actor,
              }),
            ],
    };
  });
}

export async function archiveProject(
  principal: Principal,
  projectId: string,
): Promise<{ project: ProjectRow; actions: SyncAction[] }> {
  assertCan(principal, 'project:manage');

  return await db.transaction(async (tx) => {
    await assertProjectVisible(tx, principal, projectId);
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    const [updated] = await tx
      .update(schema.project)
      .set({ archivedAt: new Date(), updatedAt: new Date(), syncId })
      .where(
        and(
          eq(schema.project.id, projectId),
          eq(schema.project.organizationId, principal.organizationId),
        ),
      )
      .returning();
    const project = requireRow(updated, 'That project does not exist.');
    return {
      project,
      actions: [
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: await projectScopes(tx, project),
          action: 'archive',
          model: 'project',
          modelId: project.id,
          data: project,
          actor,
        }),
      ],
    };
  });
}

export async function deleteProject(
  principal: Principal,
  projectId: string,
): Promise<SyncAction[]> {
  assertCan(principal, 'project:manage');

  return await db.transaction(async (tx) => {
    await assertProjectVisible(tx, principal, projectId);
    const [existing] = await tx
      .select()
      .from(schema.project)
      .where(
        and(
          eq(schema.project.id, projectId),
          eq(schema.project.organizationId, principal.organizationId),
        ),
      )
      .limit(1);
    const project = requireRow(existing, 'That project does not exist.');

    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    const reach = await projectScopes(tx, project);
    await tx.delete(schema.project).where(eq(schema.project.id, projectId));
    await reconcileWatchedRepositories(tx, principal.organizationId);
    return [
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: reach,
        action: 'delete',
        model: 'project',
        modelId: projectId,
        data: { id: projectId },
        actor,
      }),
    ];
  });
}

export async function listProjects(
  principal: Principal,
  options: { includeArchived?: boolean } = {},
): Promise<ProjectRow[]> {
  assertCan(principal, 'project:read');
  const filters = [
    eq(schema.project.organizationId, principal.organizationId),
    visibleProjectFilter(principal),
  ];
  if (options.includeArchived !== true) filters.push(isNull(schema.project.archivedAt));
  return await db
    .select()
    .from(schema.project)
    .where(and(...filters))
    .orderBy(asc(schema.project.sortOrder), asc(schema.project.name));
}

export async function getProject(principal: Principal, projectId: string): Promise<ProjectRow> {
  assertCan(principal, 'project:read');
  const [row] = await db
    .select()
    .from(schema.project)
    .where(
      and(
        eq(schema.project.id, projectId),
        eq(schema.project.organizationId, principal.organizationId),
        visibleProjectFilter(principal),
      ),
    )
    .limit(1);
  return requireRow(row, 'That project does not exist.');
}

export async function addProjectTeam(
  principal: Principal,
  projectId: string,
  teamId: string,
): Promise<SyncAction[]> {
  assertCan(principal, 'project:manage');

  return await db.transaction(async (tx) => {
    await lockProjectForMutation(tx, principal, projectId);
    await assertTeamsInOrganization(tx, principal.organizationId, [teamId]);
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    await tx
      .insert(schema.projectTeam)
      .values({ id: newId(), projectId, teamId })
      .onConflictDoNothing();
    return [
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: [scopes.project(projectId), scopes.team(teamId)],
        action: 'update',
        model: 'project',
        modelId: projectId,
        data: { projectId, teamId },
        actor,
      }),
    ];
  });
}

export async function removeProjectTeam(
  principal: Principal,
  projectId: string,
  teamId: string,
): Promise<SyncAction[]> {
  assertCan(principal, 'project:manage');

  return await db.transaction(async (tx) => {
    await lockProjectForMutation(tx, principal, projectId);
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    await tx
      .delete(schema.projectTeam)
      .where(
        and(eq(schema.projectTeam.projectId, projectId), eq(schema.projectTeam.teamId, teamId)),
      );
    return [
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: [scopes.project(projectId), scopes.team(teamId)],
        action: 'update',
        model: 'project',
        modelId: projectId,
        data: { projectId, teamId, removed: true },
        actor,
      }),
    ];
  });
}

export async function listProjectTeams(
  principal: Principal,
  projectId: string,
): Promise<{ teamId: string }[]> {
  assertCan(principal, 'project:read');
  await assertProjectVisible(db, principal, projectId);
  return await db
    .select({ teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, projectId));
}

export async function postProjectUpdate(
  principal: Principal,
  projectId: string,
  input: unknown,
): Promise<{ update: ProjectUpdateRow; project: ProjectRow; actions: SyncAction[] }> {
  assertCan(principal, 'project:manage');
  const parsed = projectUpdatePostSchema.parse(input);

  return await db.transaction(async (tx) => {
    await assertProjectVisible(tx, principal, projectId);
    const syncId = await nextSyncId(tx);
    const actor = await principalActor(tx, principal);
    const [created] = await tx
      .insert(schema.projectUpdate)
      .values({
        id: newId(),
        organizationId: principal.organizationId,
        projectId,
        authorId: principal.userId,
        health: parsed.health,
        body: parsed.body,
        syncId,
      })
      .returning();
    const update = requireRow(created, 'The project update could not be posted.');

    const [updatedProject] = await tx
      .update(schema.project)
      .set({ health: parsed.health, updatedAt: new Date(), syncId })
      .where(
        and(
          eq(schema.project.id, projectId),
          eq(schema.project.organizationId, principal.organizationId),
        ),
      )
      .returning();
    const project = requireRow(updatedProject, 'That project does not exist.');

    const leadId = project.leadId;
    const canNotifyLead =
      leadId !== null &&
      leadId !== principal.userId &&
      (await lockNotificationSubjectAccess(tx, {
        organizationId: project.organizationId,
        userId: leadId,
        subjectType: 'project',
        subjectId: project.id,
      }));
    const notifications = canNotifyLead
      ? await notifyRecipients(tx, [
          {
            organizationId: project.organizationId,
            type: 'project_update',
            reason: 'subscribed',
            actor,
            entityType: 'project',
            entityId: project.id,
            userIds: [leadId],
            title: `${project.name}: ${parsed.health.replaceAll('_', ' ')}`,
            body: truncate(update.body, NOTIFICATION_BODY_LIMIT),
            url: `/projects/${project.slug}/activity`,
            source: {
              sourceEventKey: `orbit-project-update:${update.id}`,
              subjectType: 'project',
              subjectKey: projectConversationKey(project.id),
              occurredAt: update.createdAt,
              payload: { subjectId: project.id, updateId: update.id },
            },
          },
        ])
      : [];

    return {
      update,
      project,
      actions: [
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: await projectScopes(tx, project),
          action: 'update',
          model: 'project',
          modelId: project.id,
          data: { ...project, latestUpdate: update },
          actor,
        }),
        ...notifications,
      ],
    };
  });
}

export async function listProjectUpdates(
  principal: Principal,
  projectId: string,
  limit = 20,
): Promise<ProjectUpdateRow[]> {
  assertCan(principal, 'project:read');
  await assertProjectVisible(db, principal, projectId);
  return await db
    .select()
    .from(schema.projectUpdate)
    .where(
      and(
        eq(schema.projectUpdate.projectId, projectId),
        eq(schema.projectUpdate.organizationId, principal.organizationId),
      ),
    )
    .orderBy(desc(schema.projectUpdate.createdAt))
    .limit(limit);
}

export interface WorkspaceProjectUpdateRow {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectSlug: string;
  readonly authorId: string;
  readonly health: string;
  readonly body: string;
  readonly createdAt: Date;
}

export async function listWorkspaceProjectUpdates(
  principal: Principal,
): Promise<WorkspaceProjectUpdateRow[]> {
  assertCan(principal, 'project:read');

  const ranked = db
    .select({
      id: schema.projectUpdate.id,
      projectId: schema.projectUpdate.projectId,
      projectName: schema.project.name,
      projectSlug: schema.project.slug,
      authorId: schema.projectUpdate.authorId,
      health: schema.projectUpdate.health,
      body: schema.projectUpdate.body,
      createdAt: schema.projectUpdate.createdAt,
      rowNumber:
        sql<number>`row_number() over (partition by ${schema.projectUpdate.projectId} order by ${schema.projectUpdate.createdAt} desc, ${schema.projectUpdate.id} desc)`.as(
          'rn',
        ),
    })
    .from(schema.projectUpdate)
    .innerJoin(schema.project, eq(schema.project.id, schema.projectUpdate.projectId))
    .where(
      and(
        eq(schema.projectUpdate.organizationId, principal.organizationId),
        eq(schema.project.organizationId, principal.organizationId),
        isNull(schema.project.archivedAt),
        visibleProjectFilter(principal),
      ),
    )
    .as('ranked_project_updates');

  return await db
    .select({
      id: ranked.id,
      projectId: ranked.projectId,
      projectName: ranked.projectName,
      projectSlug: ranked.projectSlug,
      authorId: ranked.authorId,
      health: ranked.health,
      body: ranked.body,
      createdAt: ranked.createdAt,
    })
    .from(ranked)
    .where(eq(ranked.rowNumber, 1))
    .orderBy(desc(ranked.createdAt), desc(ranked.id));
}

export interface MilestoneProgress {
  readonly milestoneId: string;
  readonly name: string;
  readonly scope: number;
  readonly completed: number;
}

export interface ProjectProgress {
  readonly projectId: string;
  readonly scope: number;
  readonly started: number;
  readonly completed: number;
  readonly canceled: number;
  readonly milestones: MilestoneProgress[];
}

const CATEGORY_EXPRESSION = sql<string>`${schema.workflowState.category}`;

export async function projectProgress(
  principal: Principal,
  projectId: string,
): Promise<ProjectProgress> {
  assertCan(principal, 'project:read');
  await assertProjectVisible(db, principal, projectId);

  const rows = await db
    .select({
      milestoneId: schema.issue.milestoneId,
      category: CATEGORY_EXPRESSION,
      total: count(),
    })
    .from(schema.issue)
    .innerJoin(schema.workflowState, eq(schema.workflowState.id, schema.issue.stateId))
    .where(
      and(
        eq(schema.issue.organizationId, principal.organizationId),
        eq(schema.issue.projectId, projectId),
        isNull(schema.issue.archivedAt),
      ),
    )
    .groupBy(schema.issue.milestoneId, CATEGORY_EXPRESSION);

  const milestoneRows = await db
    .select({ id: schema.milestone.id, name: schema.milestone.name })
    .from(schema.milestone)
    .where(eq(schema.milestone.projectId, projectId))
    .orderBy(asc(schema.milestone.sortOrder));

  let scope = 0;
  let started = 0;
  let completed = 0;
  let canceled = 0;
  const perMilestone = new Map<string, { scope: number; completed: number }>();

  for (const row of rows) {
    if (row.category === 'canceled') {
      canceled += row.total;
      continue;
    }
    scope += row.total;
    if (row.category === 'started' || row.category === 'review') started += row.total;
    if (row.category === 'completed') completed += row.total;
    if (row.milestoneId === null) continue;
    const bucket = perMilestone.get(row.milestoneId) ?? { scope: 0, completed: 0 };
    bucket.scope += row.total;
    if (row.category === 'completed') bucket.completed += row.total;
    perMilestone.set(row.milestoneId, bucket);
  }

  return {
    projectId,
    scope,
    started,
    completed,
    canceled,
    milestones: milestoneRows.map((milestone) => ({
      milestoneId: milestone.id,
      name: milestone.name,
      scope: perMilestone.get(milestone.id)?.scope ?? 0,
      completed: perMilestone.get(milestone.id)?.completed ?? 0,
    })),
  };
}

export async function listProjectsForTeams(
  principal: Principal,
  teamIds: readonly string[],
): Promise<ProjectRow[]> {
  assertCan(principal, 'project:read');
  const linkedToATeam =
    teamIds.length === 0
      ? undefined
      : inArray(
          schema.project.id,
          db
            .select({ id: schema.projectTeam.projectId })
            .from(schema.projectTeam)
            .where(inArray(schema.projectTeam.teamId, [...teamIds])),
        );
  const ownedByNobody = notExists(
    db
      .select({ id: schema.projectTeam.projectId })
      .from(schema.projectTeam)
      .where(eq(schema.projectTeam.projectId, schema.project.id)),
  );
  const reachable = linkedToATeam === undefined ? ownedByNobody : or(linkedToATeam, ownedByNobody);
  return await db
    .select()
    .from(schema.project)
    .where(
      and(
        eq(schema.project.organizationId, principal.organizationId),
        isNull(schema.project.archivedAt),
        reachable,
      ),
    )
    .orderBy(asc(schema.project.name));
}

export async function projectTeamLinks(
  principal: Principal,
  teamIds: readonly string[],
): Promise<{ projectId: string; teamId: string }[]> {
  assertCan(principal, 'project:read');
  if (teamIds.length === 0) return [];
  return await db
    .select({ projectId: schema.projectTeam.projectId, teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(inArray(schema.projectTeam.teamId, [...teamIds]));
}

const COPY_PROJECT_SUFFIX = ' (copy)';
const PROJECT_NAME_MAX = 120;

function copyProjectName(name: string): string {
  const room = PROJECT_NAME_MAX - COPY_PROJECT_SUFFIX.length;
  return `${name.length > room ? name.slice(0, room).trimEnd() : name}${COPY_PROJECT_SUFFIX}`;
}

function orderIssuesForDuplication(issues: readonly IssueRow[]): IssueRow[] {
  const result: IssueRow[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const byId = new Map(issues.map((issue) => [issue.id, issue]));

  function visit(item: IssueRow): void {
    if (visited.has(item.id) || visiting.has(item.id)) return;
    visiting.add(item.id);
    if (item.parentId !== null) {
      const parent = byId.get(item.parentId);
      if (parent !== undefined) visit(parent);
    }
    visiting.delete(item.id);
    visited.add(item.id);
    result.push(item);
  }

  for (const item of issues) {
    visit(item);
  }
  return result;
}

async function duplicateProjectMilestones(
  tx: Transaction,
  principal: Principal,
  sourceProjectId: string,
  targetProjectId: string,
  shiftDays: number,
): Promise<{ milestoneIdMap: Map<string, string>; actions: SyncAction[] }> {
  const sourceMilestones = await tx
    .select()
    .from(schema.milestone)
    .where(
      and(
        eq(schema.milestone.organizationId, principal.organizationId),
        eq(schema.milestone.projectId, sourceProjectId),
      ),
    )
    .orderBy(asc(schema.milestone.sortOrder), asc(schema.milestone.createdAt));

  const actions: SyncAction[] = [];
  const milestoneIdMap = new Map<string, string>();
  for (const sourceMilestone of sourceMilestones) {
    const milestoneTargetDate = shiftCalendarDate(sourceMilestone.targetDate, shiftDays);
    const createdMilestone = await createMilestone(
      principal,
      {
        projectId: targetProjectId,
        name: sourceMilestone.name,
        description: sourceMilestone.description,
        targetDate: milestoneTargetDate,
      },
      tx,
    );
    milestoneIdMap.set(sourceMilestone.id, createdMilestone.milestone.id);
    actions.push(...createdMilestone.actions);
  }
  return { milestoneIdMap, actions };
}

function duplicateIssueValues(
  sourceIssue: IssueRow,
  targetProjectId: string,
  targetTeamIds: readonly string[],
  milestoneIdMap: Map<string, string>,
  issueIdMap: Map<string, string>,
  labelMap: Map<string, string[]>,
  reviewerMap: Map<string, string[]>,
  shiftDays: number,
) {
  const shiftedDueDate = shiftCalendarDate(sourceIssue.dueDate, shiftDays);
  const milestoneId =
    sourceIssue.milestoneId === null ? null : (milestoneIdMap.get(sourceIssue.milestoneId) ?? null);
  const parentId =
    sourceIssue.parentId === null ? null : (issueIdMap.get(sourceIssue.parentId) ?? null);
  const teamId = targetTeamIds.includes(sourceIssue.teamId)
    ? sourceIssue.teamId
    : (targetTeamIds[0] ?? sourceIssue.teamId);
  const isSameTeam = teamId === sourceIssue.teamId;
  const stateId = isSameTeam ? sourceIssue.stateId : undefined;
  const reviewerIds = isSameTeam ? (reviewerMap.get(sourceIssue.id) ?? []) : [];
  const labelIds = isSameTeam ? (labelMap.get(sourceIssue.id) ?? []) : [];

  return {
    teamId,
    title: sourceIssue.title,
    description: sourceIssue.description,
    stateId,
    priority: sourceIssue.priority,
    assigneeId:
      sourceIssue.assigneeAgentId === null
        ? (sourceIssue.assigneeUserId ?? sourceIssue.assigneeId)
        : null,
    assigneeAgentId: sourceIssue.assigneeAgentId,
    reviewerIds,
    projectId: targetProjectId,
    milestoneId,
    parentId,
    estimate: sourceIssue.estimate,
    dueDate: shiftedDueDate,
    labelIds,
  };
}

async function duplicateProjectIssues(
  tx: Transaction,
  principal: Principal,
  sourceProjectId: string,
  targetProjectId: string,
  targetTeamIds: readonly string[],
  milestoneIdMap: Map<string, string>,
  shiftDays: number,
): Promise<SyncAction[]> {
  const sourceIssues = await tx
    .select()
    .from(schema.issue)
    .where(
      and(
        eq(schema.issue.organizationId, principal.organizationId),
        eq(schema.issue.projectId, sourceProjectId),
        isNull(schema.issue.archivedAt),
      ),
    )
    .orderBy(asc(schema.issue.sortOrder), asc(schema.issue.createdAt));

  if (sourceIssues.length === 0) return [];

  assertCan(principal, 'issue:read');
  for (const sourceIssue of sourceIssues) {
    assertInTeam(principal, teamScope(sourceIssue));
  }

  const issueIds = sourceIssues.map((issue) => issue.id);
  const [labelMap, reviewerMap] = await Promise.all([
    labelIdsByIssue(tx, issueIds),
    reviewerIdsByIssue(tx, issueIds),
  ]);

  const orderedIssues = orderIssuesForDuplication(sourceIssues);
  const issueIdMap = new Map<string, string>();
  const copiedIssues = new Map<string, IssueRow>();
  const ranksByColumn = new Map<string, number[]>();
  const actions: SyncAction[] = [];

  for (const sourceIssue of orderedIssues) {
    const input = duplicateIssueValues(
      sourceIssue,
      targetProjectId,
      targetTeamIds,
      milestoneIdMap,
      issueIdMap,
      labelMap,
      reviewerMap,
      shiftDays,
    );
    const createdIssue = await createIssue(principal, input, undefined, tx);
    issueIdMap.set(sourceIssue.id, createdIssue.issue.id);
    copiedIssues.set(sourceIssue.id, createdIssue.issue);
    const column = JSON.stringify([createdIssue.issue.teamId, createdIssue.issue.stateId]);
    const ranks = ranksByColumn.get(column) ?? [];
    ranks.push(createdIssue.issue.sortOrder);
    ranksByColumn.set(column, ranks);
    actions.push(...createdIssue.actions);
  }
  for (const ranks of ranksByColumn.values()) ranks.sort((left, right) => right - left);
  const finalRanks = new Map<string, number>();
  for (const sourceIssue of sourceIssues) {
    const copied = requireRow(copiedIssues.get(sourceIssue.id), 'The copied issue does not exist.');
    const column = JSON.stringify([copied.teamId, copied.stateId]);
    const sortOrder = requireRow(
      ranksByColumn.get(column)?.pop(),
      'The copied issue rank is missing.',
    );
    await tx.update(schema.issue).set({ sortOrder }).where(eq(schema.issue.id, copied.id));
    finalRanks.set(copied.id, sortOrder);
  }
  return actions.map((action) => {
    const sortOrder = action.model === 'issue' ? finalRanks.get(action.modelId) : undefined;
    return sortOrder === undefined ? action : { ...action, data: { ...action.data, sortOrder } };
  });
}

export async function duplicateProject(
  principal: Principal,
  projectId: string,
  input: unknown = {},
  executor?: Transaction,
): Promise<{ project: ProjectRow; actions: SyncAction[] }> {
  assertCan(principal, 'project:manage');
  const parsed = projectDuplicateSchema.parse(input);

  const perform = async (tx: Transaction) => {
    await assertProjectVisible(tx, principal, projectId);

    const [source] = await tx
      .select()
      .from(schema.project)
      .where(
        and(
          eq(schema.project.id, projectId),
          eq(schema.project.organizationId, principal.organizationId),
          isNull(schema.project.archivedAt),
        ),
      )
      .limit(1);
    const sourceProject = requireRow(source, 'That project does not exist.');

    const sourceTeamIds = await projectTeamIds(tx, sourceProject.id);
    const targetTeamIds = parsed.teamIds ?? sourceTeamIds;
    await assertTeamsInOrganization(tx, principal.organizationId, targetTeamIds);

    const name = parsed.name ?? copyProjectName(sourceProject.name);
    const startDate = shiftCalendarDate(sourceProject.startDate, parsed.shiftDays);
    const targetDate = shiftCalendarDate(sourceProject.targetDate, parsed.shiftDays);

    const { project, actions } = await createProject(
      principal,
      {
        name,
        summary: sourceProject.summary,
        description: sourceProject.description,
        instructions: sourceProject.instructions,
        status: sourceProject.status,
        health: 'no_update',
        leadId: sourceProject.leadId,
        startDate,
        targetDate,
        teamIds: targetTeamIds,
        icon: sourceProject.icon,
        color: sourceProject.color,
      },
      tx,
    );

    const { milestoneIdMap, actions: milestoneActions } = await duplicateProjectMilestones(
      tx,
      principal,
      sourceProject.id,
      project.id,
      parsed.shiftDays,
    );
    actions.push(...milestoneActions);

    if (parsed.includeIssues) {
      assertCan(principal, 'issue:create');
      const issueActions = await duplicateProjectIssues(
        tx,
        principal,
        sourceProject.id,
        project.id,
        targetTeamIds,
        milestoneIdMap,
        parsed.shiftDays,
      );
      actions.push(...issueActions);
    }

    return { project, actions };
  };

  if (executor !== undefined) {
    return await perform(executor);
  }
  return await db.transaction(perform);
}
