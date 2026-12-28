import type { Database, Transaction } from '@orbit/db';
import { and, asc, count, db, desc, eq, inArray, isNull, or, schema, sql } from '@orbit/db';
import type { NotificationEvent } from '@orbit/services/notifications';
import {
  DUPLICATE_SIMILARITY_THRESHOLD,
  ISSUE_RELATION_TYPES,
  type IssueRelationType,
  type NotificationReason,
  type NotificationType,
  PRIORITY_LABELS,
  type Priority,
  REBALANCE_THRESHOLD,
  SORT_ORDER_STEP,
} from '@orbit/shared/constants';
import { conflict, DomainError, forbidden, notFound, validationFailed } from '@orbit/shared/errors';
import type { Actor, SyncAction } from '@orbit/shared/events';
import { scopes } from '@orbit/shared/events';
import { UNSET_FILTER_VALUE } from '@orbit/shared/filters';
import type { Permission, Principal } from '@orbit/shared/policy';
import {
  assertCan,
  assertInTeam,
  can,
  canSetIssueStatus,
  isInTeam,
  teamScope,
} from '@orbit/shared/policy';
import {
  issueIdentifier,
  issueUrl,
  parseIssueIdentifier,
  sortOrderBetween,
  truncate,
} from '@orbit/shared/utils';
import {
  booleanFlag,
  createSubIssuesSchema,
  duplicateIssueQuerySchema,
  type IssueExpectedProperties,
  type IssueFilterInput,
  type IssueMoveExpected,
  issueBulkUpdateSchema,
  issueCreateSchema,
  issueFilterSchema,
  issueMarkDuplicateSchema,
  issueMoveSchema,
  issueRelationSchema,
  issueSummaryQuerySchema,
  issueUpdateSchema,
  paginationSchema,
  type subIssueItemSchema,
} from '@orbit/shared/validators';
import { getTableColumns, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { appendActivities } from '../activity/activity-service.ts';
import {
  captureCreatedCycleMembership,
  captureCycleMembershipChange,
  lockCycleAssignmentTeam,
  lockCycleAssignmentWorkspace,
} from '../analytics/membership.ts';
import { type Executor, newId, requireRow, toDateString } from '../internal.ts';
import { dedupeAudience, restrictAudience, teamReaderIds } from '../notifications/audience.ts';
import { newMentions, resolveHandles } from '../notifications/mentions.ts';
import {
  issueSubscribersByIssue,
  mentionPassage,
  NOTIFICATION_BODY_LIMIT,
  notifyRecipients,
} from '../notifications/notify.ts';
import { requireTeam, type TeamRow } from '../org/team-service.ts';
import { buildSyncAction } from '../realtime/publisher.ts';
import { nextSyncId } from '../sync/sync-id.ts';
import {
  type AgentIssueWriteContext,
  issueMutationActor,
  issueWriteTransactionFor,
} from './agent-issue-context.ts';
import { attachIssueActors, type IssueActorRead } from './issue-actor-view.ts';
import {
  applyStateTimestamps,
  type IssueRow,
  type IssueValues,
  issueScopes,
  stateTimestamps,
} from './issue-fields.ts';
import { buildIssueWhere, visibleTeamFilters } from './issue-query.ts';
import {
  assignmentActivityValues,
  assignmentRecipient,
  initialAssigneeId,
  issueAssignmentValues,
  issueCreatorValues,
} from './issue-responsibility.ts';
import { assertLabelsUsable, dropLabelsForeignToTeam, labelIdsByIssue } from './label-service.ts';
import { replaceReviewersFor, reviewerIdsByIssue } from './reviewer-service.ts';
import { initialStateFor } from './workflow-state-service.ts';

export {
  type IssueRow,
  type IssueValues,
  issueScopes,
  stateTimestamps,
} from './issue-fields.ts';

export type IssueRelationRow = typeof schema.issueRelation.$inferSelect;
export type IssueReadRow = IssueActorRead<IssueRow>;

type GroupedMoveField = 'cycleId' | 'assigneeId' | 'priority' | 'projectId' | 'milestoneId';

export { visibleTeamFilters } from './issue-query.ts';
export { REBALANCE_THRESHOLD };

export const INVERSE_RELATION: Record<IssueRelationType, IssueRelationType> = {
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  related: 'related',
  duplicate_of: 'duplicated_by',
  duplicated_by: 'duplicate_of',
};

export const PARENT_CHAIN_LIMIT = 10;

async function assertParentAllowed(
  executor: Executor,
  principal: Principal,
  issueId: string,
  parentId: string,
): Promise<void> {
  if (parentId === issueId) {
    throw conflict('An issue cannot be its own parent, directly or through its parent chain.');
  }
  const parent = await loadIssueForUpdate(executor, principal, parentId);
  let cursor: string | null = parent.parentId;
  let depth = 1;
  while (cursor !== null) {
    if (cursor === issueId) {
      throw conflict('An issue cannot be its own parent, directly or through its parent chain.');
    }
    depth += 1;
    if (depth > PARENT_CHAIN_LIMIT) throw conflict('That parent chain is too deep.');
    const rows: { parentId: string | null }[] = await executor
      .select({ parentId: schema.issue.parentId })
      .from(schema.issue)
      .where(
        and(eq(schema.issue.id, cursor), eq(schema.issue.organizationId, principal.organizationId)),
      )
      .limit(1);
    const ancestor = requireRow(rows[0], 'That parent issue does not exist.');
    cursor = ancestor.parentId;
  }
}

interface IssueDecorations {
  readonly labels: ReadonlyMap<string, string[]>;
  readonly reviewers: ReadonlyMap<string, string[]>;
}

function issueAction(
  row: IssueRow,
  syncId: number,
  actor: Actor,
  action: 'insert' | 'update' | 'delete' | 'archive' | 'unarchive',
  decorations: { readonly labelIds: readonly string[]; readonly reviewerIds: readonly string[] },
  teamChanged = false,
): SyncAction {
  return buildSyncAction({
    syncId,
    organizationId: row.organizationId,
    scopes: issueScopes(row),
    action,
    model: 'issue',
    modelId: row.id,
    data: {
      ...row,
      labelIds: [...decorations.labelIds],
      reviewerIds: [...decorations.reviewerIds],
      ...(teamChanged ? { teamChanged: true } : {}),
    },
    actor,
  });
}

function issueDepartureAction(row: IssueRow, syncId: number, actor: Actor): SyncAction {
  return buildSyncAction({
    syncId,
    organizationId: row.organizationId,
    scopes: [scopes.team(row.teamId), scopes.issue(row.id)],
    action: 'delete',
    model: 'issue',
    modelId: row.id,
    data: {
      id: row.id,
      teamId: row.teamId,
      identifier: row.identifier,
      departure: true,
      syncId,
    },
    actor,
  });
}

function issueActorActions(actions: SyncAction[], rows: readonly IssueReadRow[]): SyncAction[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return actions.map((action) => {
    const issue = action.model === 'issue' ? byId.get(action.modelId) : undefined;
    if (issue === undefined || action.action === 'delete') return action;
    return {
      ...action,
      data: {
        ...action.data,
        creator: issue.creator,
        assignee: issue.assignee,
        owner: issue.owner,
      },
    };
  });
}

async function issueDecorationsByIssue(
  executor: Executor,
  issueIds: readonly string[],
): Promise<IssueDecorations> {
  const [labels, reviewers] = await Promise.all([
    labelIdsByIssue(executor, issueIds),
    reviewerIdsByIssue(executor, issueIds),
  ]);
  return { labels, reviewers };
}

async function allocateIssueNumber(executor: Executor, team: TeamRow): Promise<number> {
  const [row] = await executor
    .update(schema.team)
    .set({ issueCounter: sql`${schema.team.issueCounter} + 1` })
    .where(and(eq(schema.team.id, team.id), eq(schema.team.organizationId, team.organizationId)))
    .returning({ issueCounter: schema.team.issueCounter });
  if (row === undefined) throw notFound('That team does not exist.');
  return row.issueCounter;
}

async function allocateIssueNumbers(
  executor: Executor,
  team: TeamRow,
  count: number,
): Promise<number[]> {
  const [row] = await executor
    .update(schema.team)
    .set({ issueCounter: sql`${schema.team.issueCounter} + ${count}` })
    .where(and(eq(schema.team.id, team.id), eq(schema.team.organizationId, team.organizationId)))
    .returning({ issueCounter: schema.team.issueCounter });
  if (row === undefined) throw notFound('That team does not exist.');
  const end = row.issueCounter;
  const start = end - count + 1;
  return Array.from({ length: count }, (_, index) => start + index);
}

async function topOfColumn(executor: Executor, teamId: string, stateId: string): Promise<number> {
  const [row] = await executor
    .select({ sortOrder: schema.issue.sortOrder })
    .from(schema.issue)
    .where(and(eq(schema.issue.teamId, teamId), eq(schema.issue.stateId, stateId)))
    .orderBy(asc(schema.issue.sortOrder))
    .limit(1);
  return sortOrderBetween(null, row?.sortOrder ?? null);
}

async function stateOf(executor: Executor, stateId: string) {
  const [row] = await executor
    .select()
    .from(schema.workflowState)
    .where(eq(schema.workflowState.id, stateId))
    .limit(1);
  return requireRow(row, 'That status does not exist.');
}

const NAME_LOADERS: Record<string, (executor: Executor, id: string) => Promise<string | null>> = {
  stateId: async (executor, id) => {
    const [row] = await executor
      .select({ name: schema.workflowState.name })
      .from(schema.workflowState)
      .where(eq(schema.workflowState.id, id))
      .limit(1);
    return row?.name ?? null;
  },
  assigneeId: async (executor, id) => {
    const [row] = await executor
      .select({ name: schema.user.name })
      .from(schema.user)
      .where(eq(schema.user.id, id))
      .limit(1);
    return row?.name ?? null;
  },
  projectId: async (executor, id) => {
    const [row] = await executor
      .select({ name: schema.project.name })
      .from(schema.project)
      .where(eq(schema.project.id, id))
      .limit(1);
    return row?.name ?? null;
  },
  cycleId: async (executor, id) => {
    const [row] = await executor
      .select({ name: schema.cycle.name })
      .from(schema.cycle)
      .where(eq(schema.cycle.id, id))
      .limit(1);
    return row?.name ?? null;
  },
  milestoneId: async (executor, id) => {
    const [row] = await executor
      .select({ name: schema.milestone.name })
      .from(schema.milestone)
      .where(eq(schema.milestone.id, id))
      .limit(1);
    return row?.name ?? null;
  },
  parentId: async (executor, id) => {
    const [row] = await executor
      .select({ identifier: schema.issue.identifier })
      .from(schema.issue)
      .where(eq(schema.issue.id, id))
      .limit(1);
    return row?.identifier ?? null;
  },
};

async function describeValue(executor: Executor, field: string, value: unknown): Promise<unknown> {
  if (typeof value !== 'string') return value ?? null;
  const load = NAME_LOADERS[field];
  if (load === undefined) return value;
  const name = await load(executor, value);
  return name === null ? value : { id: value, name };
}

const BATCH_NAME_LOADERS: Record<
  string,
  (executor: Executor, ids: readonly string[]) => Promise<Map<string, string>>
> = {
  stateId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.workflowState.id, name: schema.workflowState.name })
        .from(schema.workflowState)
        .where(inArray(schema.workflowState.id, [...ids])),
    ),
  assigneeId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.user.id, name: schema.user.name })
        .from(schema.user)
        .where(inArray(schema.user.id, [...ids])),
    ),
  projectId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.project.id, name: schema.project.name })
        .from(schema.project)
        .where(inArray(schema.project.id, [...ids])),
    ),
  cycleId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.cycle.id, name: schema.cycle.name })
        .from(schema.cycle)
        .where(inArray(schema.cycle.id, [...ids])),
    ),
  milestoneId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.milestone.id, name: schema.milestone.name })
        .from(schema.milestone)
        .where(inArray(schema.milestone.id, [...ids])),
    ),
  parentId: async (executor, ids) =>
    await namesOf(
      executor
        .select({ id: schema.issue.id, name: schema.issue.identifier })
        .from(schema.issue)
        .where(inArray(schema.issue.id, [...ids])),
    ),
};

async function namesOf(
  query: Promise<{ id: string; name: string }[]>,
): Promise<Map<string, string>> {
  return new Map((await query).map((row) => [row.id, row.name]));
}

interface FieldChange {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
}

async function describeChanges(
  executor: Executor,
  changes: readonly FieldChange[],
): Promise<Map<string, unknown>> {
  const wanted = new Map<string, Set<string>>();
  for (const change of changes) {
    if (BATCH_NAME_LOADERS[change.field] === undefined) continue;
    const bucket = wanted.get(change.field) ?? new Set<string>();
    for (const value of [change.from, change.to]) {
      if (typeof value === 'string') bucket.add(value);
    }
    wanted.set(change.field, bucket);
  }

  const described = new Map<string, unknown>();
  for (const [field, ids] of wanted) {
    const load = BATCH_NAME_LOADERS[field];
    if (load === undefined || ids.size === 0) continue;
    const names = await load(executor, [...ids]);
    for (const id of ids) {
      const name = names.get(id);
      described.set(`${field}:${id}`, name === undefined ? id : { id, name });
    }
  }
  return described;
}

function describedValue(
  described: ReadonlyMap<string, unknown>,
  field: string,
  value: unknown,
): unknown {
  if (typeof value !== 'string') return value ?? null;
  return described.get(`${field}:${value}`) ?? value;
}

function collectIssueChanges(
  current: IssueRow,
  patch: ReturnType<typeof issueUpdateSchema.parse>,
): { values: IssueValues; changes: FieldChange[] } {
  const values: IssueValues = {};
  const changes: FieldChange[] = [];

  const track = <K extends keyof typeof schema.issue.$inferInsert>(
    field: K,
    next: (typeof schema.issue.$inferInsert)[K] | undefined,
  ): void => {
    if (next === undefined) return;
    const from = current[field];
    if (Object.is(next, from)) return;
    values[field] = next;
    changes.push({ field, from, to: next });
  };

  track('title', patch.title);
  track('description', patch.description);
  track('stateId', patch.stateId);
  track('priority', patch.priority);
  track('projectId', patch.projectId);
  track(
    'milestoneId',
    patch.milestoneId === undefined && values.projectId !== undefined ? null : patch.milestoneId,
  );
  track('cycleId', patch.cycleId);
  track('parentId', patch.parentId);
  track('estimate', patch.estimate);
  track('dueDate', toDateString(patch.dueDate));
  track('sortOrder', patch.sortOrder);

  return { values, changes };
}

async function loadIssue(
  executor: Executor,
  principal: Principal,
  issueId: string,
): Promise<IssueRow> {
  const [row] = await executor
    .select()
    .from(schema.issue)
    .where(
      and(eq(schema.issue.id, issueId), eq(schema.issue.organizationId, principal.organizationId)),
    )
    .limit(1);
  const issue = requireRow(row, 'That issue does not exist.');
  if (!isInTeam(principal, teamScope(issue))) throw notFound('That issue does not exist.');
  return issue;
}

async function loadIssueForUpdate(
  executor: Executor,
  principal: Principal,
  issueId: string,
): Promise<IssueRow> {
  const [row] = await executor
    .select()
    .from(schema.issue)
    .where(
      and(eq(schema.issue.id, issueId), eq(schema.issue.organizationId, principal.organizationId)),
    )
    .for('update')
    .limit(1);
  const issue = requireRow(row, 'That issue does not exist.');
  if (!isInTeam(principal, teamScope(issue))) throw notFound('That issue does not exist.');
  return issue;
}

async function replaceLabelsFor(
  executor: Executor,
  issueIds: readonly string[],
  labelIds: readonly string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  await executor.delete(schema.issueLabel).where(inArray(schema.issueLabel.issueId, [...issueIds]));
  const unique = [...new Set(labelIds)];
  if (unique.length === 0) return;
  await executor
    .insert(schema.issueLabel)
    .values(
      issueIds.flatMap((issueId) => unique.map((labelId) => ({ id: newId(), issueId, labelId }))),
    )
    .onConflictDoNothing();
}

async function replaceLabels(
  executor: Executor,
  issueId: string,
  labelIds: readonly string[],
): Promise<void> {
  await replaceLabelsFor(executor, [issueId], labelIds);
}

async function subscribeToIssues(
  executor: Executor,
  pairs: readonly { issueId: string; userId: string | null }[],
): Promise<void> {
  const rows = pairs.flatMap((pair) =>
    pair.userId === null ? [] : [{ id: newId(), issueId: pair.issueId, userId: pair.userId }],
  );
  if (rows.length === 0) return;
  await executor.insert(schema.issueSubscription).values(rows).onConflictDoNothing();
}

async function subscribeUsers(
  executor: Executor,
  issueId: string,
  userIds: readonly (string | null)[],
  syncId: number,
): Promise<void> {
  const unique = [...new Set(userIds.filter((id): id is string => id !== null))];
  if (unique.length === 0) return;
  await executor
    .insert(schema.issueSubscription)
    .values(unique.map((userId) => ({ id: newId(), issueId, userId, syncId })))
    .onConflictDoUpdate({
      target: [schema.issueSubscription.issueId, schema.issueSubscription.userId],
      set: { syncId },
    });
}

interface IssueNotificationInput {
  readonly issue: IssueRow;
  readonly createdUserIds?: readonly string[];
  readonly mentionHandles: readonly string[];
  readonly assigneeId: string | null;
  readonly statusName: string | null;
  readonly statusCategory?: string | null;
  readonly dueDateChange?: {
    readonly previous: string | null;
    readonly next: string | null;
  } | null;
  readonly updatedFields?: readonly string[];
  readonly unassignedUserId?: string | null;
  readonly priorityChange?: { readonly userId: string; readonly previous: number } | null;
}

async function issueResponsibilityChanges(tx: Executor, previous: IssueRow, issue: IssueRow) {
  const reassigned =
    previous.assigneeId !== issue.assigneeId || previous.assigneeAgentId !== issue.assigneeAgentId;
  const reprioritized = previous.priority !== issue.priority;
  const recipient = reassigned || reprioritized ? await assignmentRecipient(tx, issue) : null;
  const former = reassigned ? await assignmentRecipient(tx, previous) : null;
  return {
    assigneeId: reassigned ? recipient : null,
    unassignedUserId: former === recipient ? null : former,
    priorityChange:
      reprioritized && recipient ? { userId: recipient, previous: previous.priority } : null,
  };
}

function statusChangeGroups(entry: IssueNotificationInput, subscriberIds: readonly string[]) {
  if (entry.statusName === null) return [];
  return [
    {
      type: 'issue_status_changed' as const,
      reason: 'state_changed' as const,
      title: `${entry.issue.identifier} moved to ${entry.statusName}`,
      userIds: subscriberIds,
      pushEligible: entry.statusCategory === 'started' || entry.statusCategory === 'review',
    },
  ];
}

interface IssueNotificationGroup {
  readonly type: NotificationType;
  readonly reason: NotificationReason;
  readonly title: string;
  readonly userIds: readonly string[];
  readonly body?: string;
  readonly pushEligible?: boolean;
}

function dueDateLabel(value: string | null): string {
  return value ?? 'no due date';
}

function issueGroupsForEntry(
  entry: IssueNotificationInput,
  subscriberIds: readonly string[],
  mentionIds: readonly string[],
  actorUserIds: readonly string[],
): IssueNotificationGroup[] {
  const groups: IssueNotificationGroup[] = [
    {
      type: 'issue_created',
      reason: 'subscribed',
      title: `${entry.issue.identifier} was created`,
      userIds: entry.createdUserIds ?? [],
    },
    {
      type: 'issue_assigned',
      reason: 'assigned',
      title: `Assigned you ${entry.issue.identifier}`,
      userIds: entry.assigneeId === null ? [] : [entry.assigneeId],
    },
    {
      type: 'mention',
      reason: 'mentioned',
      title: `Mentioned you in ${entry.issue.identifier}`,
      userIds: mentionIds,
    },
    {
      type: 'issue_unassigned',
      reason: 'assigned',
      title: `You are no longer assigned to ${entry.issue.identifier}`,
      userIds: entry.unassignedUserId ? [entry.unassignedUserId] : [],
    },
    ...statusChangeGroups(entry, subscriberIds),
  ];
  if (entry.priorityChange) {
    groups.push({
      type: 'issue_priority_changed',
      reason: 'assigned',
      title: `${entry.issue.identifier} priority changed from ${PRIORITY_LABELS[entry.priorityChange.previous as Priority]} to ${PRIORITY_LABELS[entry.issue.priority as Priority]}`,
      userIds: [entry.priorityChange.userId],
    });
  }
  if (entry.dueDateChange !== undefined && entry.dueDateChange !== null) {
    groups.push({
      type: 'issue_due_date_changed',
      reason: 'subscribed',
      title: `${entry.issue.identifier} due date changed`,
      body: `Due date changed from ${dueDateLabel(entry.dueDateChange.previous)} to ${dueDateLabel(entry.dueDateChange.next)}.`,
      userIds: subscriberIds,
    });
  }
  if ((entry.updatedFields?.length ?? 0) > 0) {
    groups.push({
      type: 'issue_updated',
      reason: 'subscribed',
      title: `${entry.issue.identifier} was updated`,
      body: `Changed: ${entry.updatedFields?.join(', ') ?? ''}`,
      userIds: subscriberIds,
    });
  }
  return dedupeAudience(groups, actorUserIds);
}

function issueNotificationBody(
  group: IssueNotificationGroup,
  entry: IssueNotificationInput,
): string {
  if (group.body !== undefined) return group.body;
  if (group.type === 'mention')
    return mentionPassage(entry.issue.description, entry.mentionHandles);
  return truncate(entry.issue.title, NOTIFICATION_BODY_LIMIT);
}

async function issueNotifications(
  tx: Executor,
  principal: Principal,
  actor: Actor,
  entries: readonly IssueNotificationInput[],
): Promise<SyncAction[]> {
  const relevant = entries.filter(
    (entry) =>
      entry.mentionHandles.length > 0 ||
      (entry.createdUserIds?.length ?? 0) > 0 ||
      entry.assigneeId !== null ||
      entry.statusName !== null ||
      entry.dueDateChange != null ||
      (entry.updatedFields?.length ?? 0) > 0 ||
      entry.unassignedUserId != null ||
      entry.priorityChange != null,
  );
  if (relevant.length === 0) return [];

  const subscribers = await issueSubscribersByIssue(
    tx,
    relevant
      .filter(
        (entry) =>
          entry.statusName !== null ||
          entry.dueDateChange != null ||
          (entry.updatedFields?.length ?? 0) > 0,
      )
      .map((entry) => entry.issue.id),
  );
  const mentionsByEntry = await resolveMentionsPerEntry(tx, principal.organizationId, relevant);

  const actorUserIds = actor.type === 'user' ? [principal.userId] : [];
  const audiences = relevant.map((entry) => ({
    entry,
    groups: issueGroupsForEntry(
      entry,
      subscribers.get(entry.issue.id) ?? [],
      mentionsByEntry.get(entry.issue.id) ?? [],
      actorUserIds,
    ),
  }));

  const readersByTeam = await resolveReadersPerTeam(tx, audiences);

  const events: NotificationEvent[] = [];
  for (const { entry, groups } of audiences) {
    const readers = readersByTeam.get(entry.issue.teamId) ?? new Set<string>();
    for (const group of restrictAudience(groups, readers)) {
      events.push({
        organizationId: entry.issue.organizationId,
        type: group.type,
        reason: group.reason,
        actor,
        entityType: 'issue',
        entityId: entry.issue.id,
        userIds: [...group.userIds],
        title: group.title,
        body: issueNotificationBody(group, entry),
        url: issueUrl(entry.issue.identifier),
        priority: entry.issue.priority,
        ...(group.pushEligible === undefined ? {} : { pushEligible: group.pushEligible }),
      });
    }
  }

  return await notifyRecipients(tx, events);
}

async function resolveMentionsPerEntry(
  tx: Executor,
  organizationId: string,
  entries: readonly IssueNotificationInput[],
): Promise<Map<string, string[]>> {
  const byKey = new Map<string, { teamId: string; handles: string[]; issueIds: string[] }>();
  for (const entry of entries) {
    if (entry.mentionHandles.length === 0) continue;
    const handles = [...new Set(entry.mentionHandles)].sort();
    const key = `${entry.issue.teamId} ${handles.join(',')}`;
    const bucket = byKey.get(key) ?? { teamId: entry.issue.teamId, handles, issueIds: [] };
    bucket.issueIds.push(entry.issue.id);
    byKey.set(key, bucket);
  }

  const resolved = new Map<string, string[]>();
  for (const bucket of byKey.values()) {
    const userIds = await resolveHandles(tx, organizationId, bucket.handles, bucket.teamId);
    for (const issueId of bucket.issueIds) resolved.set(issueId, userIds);
  }
  return resolved;
}

async function resolveReadersPerTeam(
  tx: Executor,
  audiences: readonly {
    entry: IssueNotificationInput;
    groups: readonly { userIds: readonly string[] }[];
  }[],
): Promise<Map<string, Set<string>>> {
  const candidates = new Map<string, { organizationId: string; userIds: Set<string> }>();
  for (const { entry, groups } of audiences) {
    const bucket = candidates.get(entry.issue.teamId) ?? {
      organizationId: entry.issue.organizationId,
      userIds: new Set<string>(),
    };
    for (const group of groups) {
      for (const id of group.userIds) bucket.userIds.add(id);
    }
    candidates.set(entry.issue.teamId, bucket);
  }

  const readers = new Map<string, Set<string>>();
  for (const [teamId, bucket] of candidates) {
    readers.set(
      teamId,
      await teamReaderIds(tx, bucket.organizationId, teamId, [...bucket.userIds]),
    );
  }
  return readers;
}

function notificationsByEntity(actions: readonly SyncAction[]): Map<string, SyncAction[]> {
  const grouped = new Map<string, SyncAction[]>();
  for (const action of actions) {
    const entityId = action.data['entityId'];
    if (typeof entityId !== 'string') continue;
    const bucket = grouped.get(entityId) ?? [];
    bucket.push(action);
    grouped.set(entityId, bucket);
  }
  return grouped;
}

async function updateNotificationInputs(
  tx: Executor,
  changing: readonly PendingUpdate[],
  updated: ReadonlyMap<string, IssueRow>,
  statusName: string | null,
  statusCategory: string | null,
): Promise<IssueNotificationInput[]> {
  const inputs: IssueNotificationInput[] = [];
  for (const entry of changing) {
    const issue = updated.get(entry.current.id);
    if (issue === undefined) continue;
    const changed = new Set(entry.changes.map((change) => change.field));
    const dueDateChange = entry.changes.find((change) => change.field === 'dueDate');
    const updatedFields = [
      ...new Set(
        entry.changes
          .map((change) => change.field)
          .filter(
            (field) =>
              ![
                'assigneeAgentId',
                'assigneeId',
                'dueDate',
                'priority',
                'sortOrder',
                'stateId',
              ].includes(field),
          )
          .map(notificationFieldLabel),
      ),
    ];
    inputs.push({
      issue,
      mentionHandles: changed.has('description')
        ? newMentions(entry.current.description, issue.description)
        : [],
      ...(await issueResponsibilityChanges(tx, entry.current, issue)),
      statusName: changed.has('stateId') ? statusName : null,
      statusCategory: changed.has('stateId') ? statusCategory : null,
      dueDateChange:
        dueDateChange === undefined
          ? null
          : {
              previous: dueDateValue(dueDateChange.from),
              next: dueDateValue(dueDateChange.to),
            },
      updatedFields,
    });
  }
  return inputs;
}

const NOTIFICATION_FIELD_LABELS: Readonly<Record<string, string>> = {
  cycleId: 'sprint',
  description: 'description',
  estimate: 'estimate',
  labels: 'labels',
  milestoneId: 'milestone',
  parentId: 'parent issue',
  projectId: 'project',
  reviewerIds: 'reviewers',
  title: 'title',
};

function notificationFieldLabel(field: string): string {
  return NOTIFICATION_FIELD_LABELS[field] ?? field;
}

function dueDateValue(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' ? value.slice(0, 10) : null;
}

export interface CreatedIssue {
  readonly issue: IssueReadRow;
  readonly actions: SyncAction[];
}

async function assertCycleInWorkspace(
  executor: Executor,
  organizationId: string,
  cycleId: string,
): Promise<void> {
  const [row] = await executor
    .select({
      id: schema.cycle.id,
      completedAt: schema.cycle.completedAt,
      archivedAt: schema.cycle.archivedAt,
      endsAt: schema.cycle.endsAt,
    })
    .from(schema.cycle)
    .where(and(eq(schema.cycle.id, cycleId), eq(schema.cycle.organizationId, organizationId)))
    .limit(1);
  const cycle = requireRow(row, 'That sprint does not exist.');
  if (
    cycle.completedAt !== null ||
    cycle.archivedAt !== null ||
    cycle.endsAt.getTime() <= Date.now()
  ) {
    throw validationFailed('That sprint is no longer open.');
  }
}

async function projectTeamIds(executor: Executor, projectId: string): Promise<string[]> {
  const rows = await executor
    .select({ teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, projectId));
  return rows.map((row) => row.teamId);
}

async function assertProjectInTeam(
  executor: Executor,
  organizationId: string,
  teamId: string,
  projectId: string,
): Promise<void> {
  const [row] = await executor
    .select({ organizationId: schema.project.organizationId })
    .from(schema.project)
    .where(eq(schema.project.id, projectId))
    .limit(1);
  const project = requireRow(row, 'That project does not exist.');
  if (project.organizationId !== organizationId) {
    throw validationFailed('That project belongs to another workspace.');
  }
  const teams = await projectTeamIds(executor, projectId);
  if (teams.length > 0 && !teams.includes(teamId)) {
    throw validationFailed('That project belongs to another team.');
  }
}

async function assertMilestoneInTeam(
  executor: Executor,
  organizationId: string,
  teamId: string,
  milestoneId: string,
  projectId: string | null | undefined,
): Promise<void> {
  const [row] = await executor
    .select({
      organizationId: schema.milestone.organizationId,
      projectId: schema.milestone.projectId,
    })
    .from(schema.milestone)
    .where(eq(schema.milestone.id, milestoneId))
    .limit(1);
  const milestone = requireRow(row, 'That milestone does not exist.');
  if (milestone.organizationId !== organizationId) {
    throw validationFailed('That milestone belongs to another workspace.');
  }
  if (projectId !== undefined && projectId !== milestone.projectId) {
    throw validationFailed('That milestone belongs to another project.');
  }
  const teams = await projectTeamIds(executor, milestone.projectId);
  if (teams.length > 0 && !teams.includes(teamId)) {
    throw validationFailed('That milestone belongs to another team.');
  }
}

async function projectFitsTeam(
  executor: Executor,
  teamId: string,
  projectId: string | null,
): Promise<boolean> {
  if (projectId === null) return false;
  const rows = await executor
    .select({ teamId: schema.projectTeam.teamId })
    .from(schema.projectTeam)
    .where(eq(schema.projectTeam.projectId, projectId));
  if (rows.length === 0) return true;
  return rows.some((row) => row.teamId === teamId);
}

async function assertMemberOfWorkspace(
  executor: Executor,
  organizationId: string,
  userId: string | null | undefined,
): Promise<void> {
  if (userId === undefined || userId === null) return;
  const [row] = await executor
    .select({ id: schema.member.id })
    .from(schema.member)
    .where(and(eq(schema.member.organizationId, organizationId), eq(schema.member.userId, userId)))
    .limit(1);
  if (row === undefined) throw validationFailed('That person is not in this workspace.');
}

async function assertReviewersCanAccessTeam(
  executor: Executor,
  organizationId: string,
  teamId: string,
  userIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  const members = await executor
    .select({ userId: schema.member.userId, role: schema.member.role })
    .from(schema.member)
    .where(
      and(eq(schema.member.organizationId, organizationId), inArray(schema.member.userId, ids)),
    )
    .for('update');
  if (new Set(members.map((row) => row.userId)).size !== ids.length) {
    throw validationFailed('Every reviewer must be in this workspace.');
  }
  const teamMembers = await executor
    .select({ userId: schema.teamMember.userId })
    .from(schema.teamMember)
    .where(and(eq(schema.teamMember.teamId, teamId), inArray(schema.teamMember.userId, ids)))
    .for('update');
  const usersWithAccess = new Set([
    ...members.filter((row) => row.role === 'admin').map((row) => row.userId),
    ...teamMembers.map((row) => row.userId),
  ]);
  if (usersWithAccess.size !== ids.length) {
    throw validationFailed('Every reviewer must have access to this team.');
  }
}

async function assertAssignableToTeam(
  executor: Executor,
  organizationId: string,
  teamId: string,
  values: Pick<IssueValues, 'cycleId' | 'projectId' | 'milestoneId'>,
  currentProjectId?: string | null,
): Promise<void> {
  const { cycleId, projectId, milestoneId } = values;
  if (cycleId !== undefined && cycleId !== null) {
    await lockCycleAssignmentWorkspace(executor, organizationId);
    await lockCycleAssignmentTeam(executor, teamId);
    await assertCycleInWorkspace(executor, organizationId, cycleId);
  }
  if (projectId !== undefined && projectId !== null) {
    await assertProjectInTeam(executor, organizationId, teamId, projectId);
  }
  if (milestoneId !== undefined && milestoneId !== null) {
    const onProject = projectId === undefined ? currentProjectId : projectId;
    await assertMilestoneInTeam(executor, organizationId, teamId, milestoneId, onProject);
  }
}

export async function createIssue(
  principal: Principal,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
  executor?: Transaction,
): Promise<CreatedIssue> {
  assertCan(principal, 'issue:create');
  const parsed = issueCreateSchema.parse(input);

  const allocationTeam = await requireTeam(principal, parsed.teamId, executor ?? db);
  const allocatedNumber =
    writeContext === undefined && executor === undefined
      ? await allocateIssueNumber(db, allocationTeam)
      : undefined;

  const transact = issueWriteTransactionFor(
    principal,
    'issue:create',
    writeContext,
    executor ?? db,
  );
  return await transact(async (tx, principal) => {
    const team = await requireTeam(principal, parsed.teamId, tx);
    const id = newId();
    if (parsed.parentId !== null) {
      await assertParentAllowed(tx, principal, id, parsed.parentId);
    }
    await assertAssignableToTeam(tx, principal.organizationId, team.id, {
      cycleId: parsed.cycleId,
      projectId: parsed.projectId,
      milestoneId: parsed.milestoneId,
    });
    const number = allocatedNumber ?? (await allocateIssueNumber(tx, team));
    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const state =
      parsed.stateId === undefined
        ? await initialStateFor(tx, team.id)
        : await stateOf(tx, parsed.stateId);
    if (state.teamId !== team.id) {
      throw validationFailed('That status belongs to another team.');
    }
    const assigneeId = initialAssigneeId(actor, parsed);
    const assignment = await issueAssignmentValues(tx, principal, actor, team.id, {
      ...parsed,
      assigneeId,
    });
    const reviewerIds = [...new Set(parsed.reviewerIds)].sort();
    await assertMemberOfWorkspace(tx, principal.organizationId, assigneeId);
    await assertReviewersCanAccessTeam(tx, principal.organizationId, team.id, reviewerIds);
    await assertLabelsUsable(tx, principal.organizationId, team.id, parsed.labelIds);

    const now = new Date();

    const [created] = await tx
      .insert(schema.issue)
      .values({
        id,
        organizationId: principal.organizationId,
        teamId: team.id,
        number,
        identifier: issueIdentifier(team.key, number),
        title: parsed.title,
        description: parsed.description,
        stateId: state.id,
        priority: parsed.priority,
        ...issueCreatorValues(actor),
        ...assignment,
        projectId: parsed.projectId,
        milestoneId: parsed.milestoneId,
        cycleId: parsed.cycleId,
        parentId: parsed.parentId,
        estimate: parsed.estimate,
        dueDate: toDateString(parsed.dueDate) ?? null,
        sortOrder: await topOfColumn(tx, team.id, state.id),
        ...stateTimestamps(state.category, now),
        syncId,
      })
      .returning();
    const issue = requireRow(created, 'The issue could not be created.');

    await captureCreatedCycleMembership(tx, { issue, occurredAt: now });

    await replaceLabels(tx, issue.id, parsed.labelIds);
    await replaceReviewersFor(tx, [issue.id], reviewerIds);
    await subscribeUsers(
      tx,
      issue.id,
      [principal.userId, await assignmentRecipient(tx, issue), ...reviewerIds],
      syncId,
    );
    await appendActivities(tx, [
      {
        organizationId: principal.organizationId,
        issueId: issue.id,
        actor,
        field: 'created',
        from: null,
        to: { id: state.id, name: state.name },
        syncId,
      },
    ]);

    const notifications = await issueNotifications(tx, principal, actor, [
      {
        issue,
        createdUserIds: reviewerIds.filter((userId) => userId !== issue.assigneeId),
        mentionHandles: newMentions('', issue.description),
        assigneeId: await assignmentRecipient(tx, issue),
        statusName: null,
      },
    ]);

    const [readIssue] = await attachIssueActors(tx, principal.organizationId, [issue]);
    const resultIssue = requireRow(readIssue, 'That issue does not exist.');
    return {
      issue: resultIssue,
      actions: [
        issueAction(resultIssue, syncId, actor, 'insert', {
          labelIds: parsed.labelIds,
          reviewerIds,
        }),
        ...notifications,
      ],
    };
  });
}

interface SubIssueContext {
  readonly tx: Executor;
  readonly principal: Principal;
  readonly team: TeamRow;
  readonly parent: IssueRow;
  readonly defaultState: Awaited<ReturnType<typeof initialStateFor>>;
  readonly syncId: number;
  readonly actor: Actor;
  readonly now: Date;
}

async function insertSubIssue(
  context: SubIssueContext,
  item: z.infer<typeof subIssueItemSchema>,
  number: number,
): Promise<{ issue: IssueRow; actions: SyncAction[] }> {
  const { tx, principal, team, parent, defaultState, syncId, actor, now } = context;
  const state = item.stateId === undefined ? defaultState : await stateOf(tx, item.stateId);
  if (state.teamId !== team.id) {
    throw validationFailed('That status belongs to another team.');
  }
  const assigneeId = initialAssigneeId(actor, item);
  const assignment = await issueAssignmentValues(tx, principal, actor, team.id, {
    ...item,
    assigneeId,
  });
  const reviewerIds = [...new Set(item.reviewerIds)].sort();
  if (assigneeId !== null) {
    await assertMemberOfWorkspace(tx, principal.organizationId, assigneeId);
  }
  await assertReviewersCanAccessTeam(tx, principal.organizationId, team.id, reviewerIds);
  await assertAssignableToTeam(tx, principal.organizationId, team.id, {
    cycleId: item.cycleId ?? null,
    projectId: item.projectId ?? null,
    milestoneId: item.milestoneId ?? null,
  });
  await assertLabelsUsable(tx, principal.organizationId, team.id, item.labelIds);

  const id = newId();
  const [created] = await tx
    .insert(schema.issue)
    .values({
      id,
      organizationId: principal.organizationId,
      teamId: team.id,
      number,
      identifier: issueIdentifier(team.key, number),
      title: item.title,
      description: item.description,
      stateId: state.id,
      priority: item.priority,
      ...issueCreatorValues(actor),
      ...assignment,
      projectId: item.projectId ?? null,
      milestoneId: item.milestoneId ?? null,
      cycleId: item.cycleId ?? null,
      parentId: parent.id,
      estimate: item.estimate,
      dueDate: toDateString(item.dueDate) ?? null,
      sortOrder: await topOfColumn(tx, team.id, state.id),
      ...stateTimestamps(state.category, now),
      syncId,
    })
    .returning();
  const issue = requireRow(created, 'The issue could not be created.');

  await captureCreatedCycleMembership(tx, { issue, occurredAt: now });
  await replaceLabels(tx, issue.id, item.labelIds);
  await replaceReviewersFor(tx, [issue.id], reviewerIds);
  await subscribeUsers(
    tx,
    issue.id,
    [principal.userId, await assignmentRecipient(tx, issue), ...reviewerIds],
    syncId,
  );
  await appendActivities(tx, [
    {
      organizationId: principal.organizationId,
      issueId: issue.id,
      actor,
      field: 'created',
      from: null,
      to: { id: state.id, name: state.name },
      syncId,
    },
  ]);

  const notifications = await issueNotifications(tx, principal, actor, [
    {
      issue,
      createdUserIds: reviewerIds.filter((userId) => userId !== issue.assigneeId),
      mentionHandles: newMentions('', issue.description),
      assigneeId: await assignmentRecipient(tx, issue),
      statusName: null,
    },
  ]);

  return {
    issue,
    actions: [
      issueAction(issue, syncId, actor, 'insert', {
        labelIds: item.labelIds,
        reviewerIds,
      }),
      ...notifications,
    ],
  };
}

async function lockSubIssueCycleAssignments(
  executor: Executor,
  organizationId: string,
  teamId: string,
  issues: readonly ReturnType<typeof subIssueItemSchema.parse>[],
): Promise<void> {
  if (!issues.some((item) => item.cycleId != null)) return;
  await lockCycleAssignmentWorkspace(executor, organizationId);
  await lockCycleAssignmentTeam(executor, teamId);
}

async function allocateCurrentSubIssueNumbers(
  executor: Executor,
  team: TeamRow,
  reservation: { readonly teamId: string; readonly numbers: readonly number[] | undefined },
  count: number,
): Promise<readonly number[]> {
  if (reservation.teamId === team.id && reservation.numbers !== undefined)
    return reservation.numbers;
  return await allocateIssueNumbers(executor, team, count);
}

export async function createSubIssues(
  principal: Principal,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issues: IssueReadRow[]; actions: SyncAction[] }> {
  assertCan(principal, 'issue:create');
  const parsed = createSubIssuesSchema.parse(input);

  const parent = await loadIssue(db, principal, parsed.parentId);
  const allocationTeam = await requireTeam(principal, parent.teamId);
  const allocatedNumbers =
    writeContext === undefined
      ? await allocateIssueNumbers(db, allocationTeam, parsed.issues.length)
      : undefined;

  const transact = issueWriteTransactionFor(principal, 'issue:create', writeContext);
  return await transact(async (tx, principal) => {
    const currentParent = await loadIssueForUpdate(tx, principal, parsed.parentId);
    const team = await requireTeam(principal, currentParent.teamId, tx);
    await lockSubIssueCycleAssignments(tx, principal.organizationId, team.id, parsed.issues);
    const numbers = await allocateCurrentSubIssueNumbers(
      tx,
      team,
      { teamId: allocationTeam.id, numbers: allocatedNumbers },
      parsed.issues.length,
    );
    await assertParentAllowed(tx, principal, newId(), currentParent.id);

    const defaultState = await initialStateFor(tx, team.id);
    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const now = new Date();
    const context: SubIssueContext = {
      tx,
      principal,
      team,
      parent: currentParent,
      defaultState,
      syncId,
      actor,
      now,
    };

    const createdIssues: IssueRow[] = [];
    const allActions: SyncAction[] = [];

    let index = 0;
    for (const item of parsed.issues) {
      const issueNumber = numbers[index];
      index += 1;
      if (issueNumber === undefined) {
        throw validationFailed('Could not allocate issue number.');
      }
      try {
        const created = await insertSubIssue(context, item, issueNumber);
        createdIssues.push(created.issue);
        allActions.push(...created.actions);
      } catch (error) {
        if (error instanceof DomainError) {
          throw new DomainError(error.code, `Failed on item ${index}: ${error.message}`, {
            cause: error,
            ...(error.details === undefined ? {} : { details: error.details }),
          });
        }
        throw error;
      }
    }

    const issues = await attachIssueActors(tx, principal.organizationId, createdIssues);
    return { issues, actions: issueActorActions(allActions, issues) };
  });
}

export interface UpdatedIssue {
  readonly issue: IssueReadRow;
  readonly changes: FieldChange[];
  readonly actions: SyncAction[];
}

interface PendingUpdate {
  readonly current: IssueRow;
  readonly values: IssueValues;
  readonly changes: FieldChange[];
  readonly reviewerIds: readonly string[];
}

async function loadIssues(
  executor: Executor,
  organizationId: string,
  issueIds: readonly string[],
): Promise<Map<string, IssueRow>> {
  const rows = await executor
    .select()
    .from(schema.issue)
    .where(
      and(inArray(schema.issue.id, [...issueIds]), eq(schema.issue.organizationId, organizationId)),
    )
    .orderBy(asc(schema.issue.id))
    .for('update');
  return new Map(rows.map((row) => [row.id, row]));
}

function updateGroups(pending: readonly PendingUpdate[]): Map<string, PendingUpdate[]> {
  const groups = new Map<string, PendingUpdate[]>();
  for (const entry of pending) {
    const key = JSON.stringify(Object.entries(entry.values).sort());
    const bucket = groups.get(key) ?? [];
    bucket.push(entry);
    groups.set(key, bucket);
  }
  return groups;
}

interface UpdateContext {
  readonly tx: Executor;
  readonly principal: Principal;
  readonly parsed: ReturnType<typeof issueUpdateSchema.parse>;
  readonly state: Awaited<ReturnType<typeof stateOf>> | null;
  readonly now: Date;
  readonly reviewers: ReadonlyMap<string, string[]>;
  readonly labels: ReadonlyMap<string, string[]>;
}

async function collectAssignmentChanges(
  tx: Executor,
  principal: Principal,
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
  current: IssueRow,
  values: IssueValues,
  changes: FieldChange[],
): Promise<void> {
  const actor = await issueMutationActor(tx, principal);
  const assignment = await issueAssignmentValues(
    tx,
    principal,
    actor,
    current.teamId,
    parsed,
    current,
  );
  if (assignment.assigneeId === undefined) return;
  Object.assign(values, assignment);
  const change = await assignmentActivityValues(tx, principal.organizationId, current, {
    ...current,
    ...assignment,
  });
  changes.push({ field: 'assigneeId', ...change });
}

async function pendingUpdateFor(context: UpdateContext, current: IssueRow): Promise<PendingUpdate> {
  const { tx, principal, parsed, state, now, reviewers, labels } = context;
  assertInTeam(principal, teamScope(current));

  const { values, changes } = collectIssueChanges(current, parsed);
  const currentLabelIds = [...(labels.get(current.id) ?? [])].sort();
  const nextLabelIds = parsed.labelIds === undefined ? null : [...new Set(parsed.labelIds)].sort();
  if (
    nextLabelIds !== null &&
    (nextLabelIds.length !== currentLabelIds.length ||
      nextLabelIds.some((labelId, index) => labelId !== currentLabelIds[index]))
  ) {
    changes.push({ field: 'labels', from: currentLabelIds, to: nextLabelIds });
  }
  await collectAssignmentChanges(tx, principal, parsed, current, values, changes);
  const currentReviewerIds = reviewers.get(current.id) ?? [];
  const reviewerIds =
    parsed.reviewerIds === undefined ? currentReviewerIds : [...new Set(parsed.reviewerIds)].sort();
  if (
    parsed.reviewerIds !== undefined &&
    (reviewerIds.length !== currentReviewerIds.length ||
      reviewerIds.some((reviewerId, index) => reviewerId !== currentReviewerIds[index]))
  ) {
    changes.push({ field: 'reviewerIds', from: currentReviewerIds, to: reviewerIds });
  }
  if (values.parentId !== undefined && values.parentId !== null) {
    await assertParentAllowed(tx, principal, current.id, values.parentId);
  }
  if (values.stateId !== undefined) {
    if (state === null || state.teamId !== current.teamId) {
      throw validationFailed('That status belongs to another team.');
    }
    assertIssueStatusTransition(principal, current.stateId, state.id, state.category);
    Object.assign(values, applyStateTimestamps(current, state.category, now));
  }
  await assertMemberOfWorkspace(tx, principal.organizationId, values.assigneeId);
  await assertReviewersCanAccessTeam(tx, principal.organizationId, current.teamId, reviewerIds);
  await assertAssignableToTeam(
    tx,
    principal.organizationId,
    current.teamId,
    values,
    current.projectId,
  );
  if (parsed.labelIds !== undefined) {
    await assertLabelsUsable(tx, principal.organizationId, current.teamId, parsed.labelIds);
  }
  return { current, values, changes, reviewerIds };
}

function assertIssueStatusTransition(
  principal: Principal,
  currentStateId: string,
  nextStateId: string,
  nextCategory: string,
): void {
  if (nextStateId !== currentStateId && !canSetIssueStatus(principal.role, nextCategory)) {
    throw forbidden('Only admins can complete tasks.');
  }
}

async function replaceChangedReviewers(
  tx: Executor,
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
  changing: readonly PendingUpdate[],
): Promise<void> {
  if (parsed.reviewerIds === undefined) return;
  await replaceReviewersFor(
    tx,
    changing.map((entry) => entry.current.id),
    parsed.reviewerIds,
  );
}

async function subscribeChangedReviewers(
  tx: Executor,
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
  changing: readonly PendingUpdate[],
  syncId: number,
): Promise<void> {
  if (parsed.reviewerIds === undefined) return;
  const subscriptions = changing.flatMap((entry) =>
    entry.reviewerIds.map((userId) => ({
      id: newId(),
      issueId: entry.current.id,
      userId,
      syncId,
    })),
  );
  if (subscriptions.length === 0) return;
  await tx
    .insert(schema.issueSubscription)
    .values(subscriptions)
    .onConflictDoUpdate({
      target: [schema.issueSubscription.issueId, schema.issueSubscription.userId],
      set: { syncId },
    });
}

function formatExpectedDueDate(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function checkPropertyMatch(expected: unknown, current: unknown, label: string): void {
  if (expected === undefined || current === expected) {
    return;
  }
  throw conflict(`Cannot undo: ${label} was changed by another update.`);
}

function checkArrayMatch(
  expected: readonly string[] | undefined,
  current: readonly string[],
  label: string,
): void {
  if (expected === undefined) {
    return;
  }
  if (expected.length !== current.length) {
    throw conflict(`Cannot undo: ${label} was changed by another update.`);
  }
  const expectedSorted = [...expected].sort();
  const currentSorted = [...current].sort();
  for (let i = 0; i < expectedSorted.length; i++) {
    if (expectedSorted[i] !== currentSorted[i]) {
      throw conflict(`Cannot undo: ${label} was changed by another update.`);
    }
  }
}

function checkDueDateMatch(
  expected: Date | string | null | undefined,
  current: string | null,
): void {
  if (expected === undefined) {
    return;
  }
  const currentIso = current === null ? null : current.slice(0, 10);
  const expectedIso = formatExpectedDueDate(expected);
  if (currentIso !== expectedIso) {
    throw conflict('Cannot undo: due date was changed by another update.');
  }
}

export function assertExpectedIssueState(
  current: IssueRow,
  expected: IssueExpectedProperties,
  currentLabels: readonly string[],
  currentReviewers: readonly string[],
): void {
  checkPropertyMatch(expected.stateId, current.stateId, 'state');
  checkPropertyMatch(expected.assigneeId, current.assigneeId, 'assignee');
  checkPropertyMatch(expected.assigneeAgentId, current.assigneeAgentId, 'agent assignee');
  checkPropertyMatch(expected.priority, current.priority, 'priority');
  checkPropertyMatch(expected.estimate, current.estimate, 'estimate');
  checkPropertyMatch(expected.projectId, current.projectId, 'project');
  checkPropertyMatch(expected.milestoneId, current.milestoneId, 'milestone');
  checkPropertyMatch(expected.cycleId, current.cycleId, 'sprint cycle');
  checkPropertyMatch(expected.parentId, current.parentId, 'parent');
  checkDueDateMatch(expected.dueDate, current.dueDate);
  checkArrayMatch(expected.labelIds, currentLabels, 'labels');
  checkArrayMatch(expected.reviewerIds, currentReviewers, 'reviewers');
}

async function assertExpectedUpdates(
  tx: Executor,
  loaded: ReadonlyMap<string, IssueRow>,
  issueIds: readonly string[],
  expected: IssueExpectedProperties,
): Promise<void> {
  const labels = expected.labelIds === undefined ? null : await labelIdsByIssue(tx, issueIds);
  const reviewers =
    expected.reviewerIds === undefined ? null : await reviewerIdsByIssue(tx, issueIds);

  for (const issueId of issueIds) {
    const current = requireRow(loaded.get(issueId), 'That issue does not exist.');
    const currentLabels = labels === null ? [] : (labels.get(issueId) ?? []);
    const currentReviewers = reviewers === null ? [] : (reviewers.get(issueId) ?? []);
    assertExpectedIssueState(current, expected, currentLabels, currentReviewers);
  }
}

async function labelsForIssueUpdate(
  tx: Executor,
  labelIds: readonly string[] | undefined,
  issueIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (labelIds === undefined) return new Map();
  return await labelIdsByIssue(tx, issueIds);
}

async function applyIssueUpdates(
  tx: Executor,
  principal: Principal,
  issueIds: readonly string[],
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
): Promise<UpdatedIssue[]> {
  const lockIds = parsed.parentId == null ? issueIds : [...issueIds, parsed.parentId];
  const locked = await loadIssues(tx, principal.organizationId, lockIds);
  const targetIds = new Set(issueIds);
  const loaded = new Map([...locked].filter(([id]) => targetIds.has(id)));
  if (parsed.expected !== undefined) {
    await assertExpectedUpdates(tx, loaded, issueIds, parsed.expected);
  }
  if (parsed.cycleId !== undefined) {
    await lockCycleAssignmentWorkspace(tx, principal.organizationId);
    const teamIds = [...new Set([...loaded.values()].map((issue) => issue.teamId))].sort();
    for (const teamId of teamIds) await lockCycleAssignmentTeam(tx, teamId);
  }
  const now = new Date();
  const state = parsed.stateId === undefined ? null : await stateOf(tx, parsed.stateId);
  const reviewers = await reviewerIdsByIssue(tx, issueIds);
  const labels = await labelsForIssueUpdate(tx, parsed.labelIds, issueIds);
  const context: UpdateContext = { tx, principal, parsed, state, now, reviewers, labels };

  const pending: PendingUpdate[] = [];
  for (const issueId of issueIds) {
    const current = requireRow(loaded.get(issueId), 'That issue does not exist.');
    pending.push(await pendingUpdateFor(context, current));
  }

  const changing = pending.filter((entry) => entry.changes.length > 0);
  if (changing.length === 0) {
    const issues = await attachIssueActors(
      tx,
      principal.organizationId,
      pending.map((entry) => entry.current),
    );
    return issues.map((issue) => ({ issue, changes: [], actions: [] }));
  }

  const syncId = await nextSyncId(tx);
  const actor = await issueMutationActor(tx, principal);

  const updated = new Map<string, IssueRow>();
  for (const [, group] of updateGroups(changing)) {
    const first = group[0];
    if (first === undefined) continue;
    const rows = await tx
      .update(schema.issue)
      .set({ ...first.values, updatedAt: now, syncId })
      .where(
        inArray(
          schema.issue.id,
          group.map((entry) => entry.current.id),
        ),
      )
      .returning();
    for (const row of rows) updated.set(row.id, row);
  }

  for (const entry of changing) {
    const issue = updated.get(entry.current.id);
    if (issue === undefined || issue.cycleId === entry.current.cycleId) continue;
    await captureCycleMembershipChange(tx, {
      issue,
      fromCycleId: entry.current.cycleId,
      toCycleId: issue.cycleId,
      occurredAt: now,
      entryKind: 'added',
    });
  }

  if (parsed.labelIds !== undefined) {
    await replaceLabelsFor(
      tx,
      changing.map((entry) => entry.current.id),
      parsed.labelIds,
    );
  }

  await replaceChangedReviewers(tx, parsed, changing);

  const assigned = await Promise.all(
    changing
      .filter((entry) => entry.values.assigneeId !== undefined)
      .map(async (entry) => ({
        issueId: entry.current.id,
        userId: await assignmentRecipient(
          tx,
          requireRow(updated.get(entry.current.id), 'That issue does not exist.'),
        ),
      })),
  );
  await subscribeToIssues(tx, assigned);
  await subscribeChangedReviewers(tx, parsed, changing, syncId);

  const described = await describeChanges(
    tx,
    changing.flatMap((entry) => entry.changes),
  );
  await appendActivities(
    tx,
    changing.flatMap((entry) =>
      entry.changes.map((change) => ({
        organizationId: principal.organizationId,
        issueId: entry.current.id,
        actor,
        field: change.field,
        from: describedValue(described, change.field, change.from),
        to: describedValue(described, change.field, change.to),
        syncId,
      })),
    ),
  );

  const notifications = await updateNotifications(tx, principal, actor, {
    changing,
    updated,
    state,
  });
  const decorations = await issueDecorationsByIssue(
    tx,
    pending.map((entry) => entry.current.id),
  );

  const issues = await attachIssueActors(
    tx,
    principal.organizationId,
    pending.map((entry) => updated.get(entry.current.id) ?? entry.current),
  );
  return updateResults(
    pending,
    updated,
    new Map(issues.map((issue) => [issue.id, issue])),
    { notifications, ...decorations },
    syncId,
    actor,
  );
}

async function updateNotifications(
  tx: Executor,
  principal: Principal,
  actor: Actor,
  context: {
    readonly changing: readonly PendingUpdate[];
    readonly updated: ReadonlyMap<string, IssueRow>;
    readonly state: { readonly category: string; readonly name: string } | null;
  },
): Promise<Map<string, SyncAction[]>> {
  const statusName = context.state === null ? null : context.state.name;
  const statusCategory = context.state === null ? null : context.state.category;
  const inputs = await updateNotificationInputs(
    tx,
    context.changing,
    context.updated,
    statusName,
    statusCategory,
  );
  return notificationsByEntity(await issueNotifications(tx, principal, actor, inputs));
}

interface UpdateDecorations {
  readonly notifications: ReadonlyMap<string, SyncAction[]>;
  readonly labels: ReadonlyMap<string, string[]>;
  readonly reviewers: ReadonlyMap<string, string[]>;
}

function updateResults(
  pending: readonly PendingUpdate[],
  updated: ReadonlyMap<string, IssueRow>,
  issues: ReadonlyMap<string, IssueReadRow>,
  decorations: UpdateDecorations,
  syncId: number,
  actor: Actor,
): UpdatedIssue[] {
  return pending.map((entry) => {
    const issue = requireRow(issues.get(entry.current.id), 'That issue does not exist.');
    if (!updated.has(issue.id)) return { issue, changes: [], actions: [] };
    return {
      issue,
      changes: entry.changes,
      actions: [
        issueAction(issue, syncId, actor, 'update', {
          labelIds: decorations.labels.get(issue.id) ?? [],
          reviewerIds: decorations.reviewers.get(issue.id) ?? [],
        }),
        ...(decorations.notifications.get(issue.id) ?? []),
      ],
    };
  });
}

async function applyIssueUpdate(
  tx: Executor,
  principal: Principal,
  issueId: string,
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
): Promise<UpdatedIssue> {
  const [result] = await applyIssueUpdates(tx, principal, [issueId], parsed);
  return requireRow(result, 'That issue does not exist.');
}

function issueUpdatePermission(
  principal: Principal,
  parsed: ReturnType<typeof issueUpdateSchema.parse>,
): Permission {
  if (parsed.title !== undefined || parsed.description !== undefined) {
    assertCan(principal, 'issue:content:update');
  }
  if (parsed.parentId !== undefined && parsed.parentId !== null) {
    assertCan(principal, 'issue:create');
  }
  if (can(principal, 'issue:update')) return 'issue:update';

  const fields = Object.keys(parsed).filter((field) => field !== 'expected');
  if (fields.length === 1 && fields[0] === 'stateId') {
    assertCan(principal, 'issue:status:update');
    return 'issue:status:update';
  }

  assertCan(principal, 'issue:update');
  return 'issue:update';
}

export async function updateIssue(
  principal: Principal,
  issueId: string,
  patch: unknown,
  database: Database = db,
  writeContext?: AgentIssueWriteContext,
): Promise<UpdatedIssue> {
  const parsed = issueUpdateSchema.parse(patch);
  const permission = issueUpdatePermission(principal, parsed);
  const transact = issueWriteTransactionFor(principal, permission, writeContext, database);
  return await transact(async (tx, principal) => applyIssueUpdate(tx, principal, issueId, parsed));
}

function orderOf(issues: ReadonlyMap<string, IssueRow>, issueId: string | null): number | null {
  if (issueId === null) return null;
  return requireRow(issues.get(issueId), 'That issue does not exist.').sortOrder;
}

async function columnIssueIds(
  executor: Transaction,
  principal: Principal,
  teamId: string,
  stateId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ id: schema.issue.id })
    .from(schema.issue)
    .where(
      and(
        eq(schema.issue.organizationId, principal.organizationId),
        eq(schema.issue.teamId, teamId),
        eq(schema.issue.stateId, stateId),
      ),
    )
    .orderBy(asc(schema.issue.id));
  return rows.map((row) => row.id);
}

async function lockMoveIssues(
  executor: Transaction,
  principal: Principal,
  issueId: string,
  parsed: MoveInput,
): Promise<Map<string, IssueRow>> {
  const current = await loadIssue(executor, principal, issueId);
  const snapshots = new Map([[issueId, current]]);
  for (const id of [parsed.beforeId, parsed.afterId]) {
    if (id !== null && !snapshots.has(id))
      snapshots.set(id, await loadIssue(executor, principal, id));
  }
  const before = orderOf(snapshots, parsed.beforeId);
  const after = orderOf(snapshots, parsed.afterId);
  const teamId = parsed.teamId ?? current.teamId;
  const stateId = parsed.stateId ?? current.stateId;
  const columnIds =
    before !== null && after !== null && Math.abs(after - before) < REBALANCE_THRESHOLD
      ? await columnIssueIds(executor, principal, teamId, stateId)
      : [];
  const locked = new Map<string, IssueRow>();
  for (const id of [...new Set([...snapshots.keys(), ...columnIds])].sort()) {
    locked.set(id, await loadIssueForUpdate(executor, principal, id));
  }
  const lockedCurrent = requireRow(locked.get(issueId), 'That issue does not exist.');
  if (lockedCurrent.teamId !== current.teamId || lockedCurrent.stateId !== current.stateId)
    throw conflict('The issue changed while moving. Retry the move.');
  for (const id of columnIds) {
    const issue = requireRow(locked.get(id), 'That issue does not exist.');
    if (issue.teamId !== teamId || issue.stateId !== stateId)
      throw conflict('The column changed while rebalancing. Retry the move.');
  }
  return locked;
}

async function rebalanceColumn(
  executor: Transaction,
  principal: Principal,
  column: {
    readonly teamId: string;
    readonly stateId: string;
    readonly issues: Map<string, IssueRow>;
  },
  syncId: number,
): Promise<IssueRow[]> {
  const rows = await columnIssueIds(executor, principal, column.teamId, column.stateId);
  const locked = rows.map((id) => {
    const issue = column.issues.get(id);
    if (issue === undefined || issue.teamId !== column.teamId || issue.stateId !== column.stateId)
      throw conflict('The column changed while rebalancing. Retry the move.');
    return issue;
  });
  locked.sort(
    (left, right) =>
      left.sortOrder - right.sortOrder ||
      left.createdAt.getTime() - right.createdAt.getTime() ||
      left.id.localeCompare(right.id),
  );
  const updated: IssueRow[] = [];
  for (const [index, row] of locked.entries()) {
    const [next] = await executor
      .update(schema.issue)
      .set({ sortOrder: (index + 1) * SORT_ORDER_STEP, syncId })
      .where(eq(schema.issue.id, row.id))
      .returning();
    if (next !== undefined) {
      updated.push(next);
      column.issues.set(next.id, next);
    }
  }
  return updated;
}

export interface MovedIssue {
  readonly issue: IssueReadRow;
  readonly rebalanced: IssueReadRow[];
  readonly actions: SyncAction[];
}

interface RegroupingInput {
  readonly cycleId?: string | null | undefined;
  readonly assigneeId?: string | null | undefined;
  readonly priority?: number | undefined;
  readonly projectId?: string | null | undefined;
  readonly milestoneId?: string | null | undefined;
}

function applyRegrouping(
  parsed: RegroupingInput,
  current: IssueRow,
  values: IssueValues,
): GroupedMoveField[] {
  const regrouped: GroupedMoveField[] = [];
  const regroup = <Field extends GroupedMoveField>(
    field: Field,
    next: IssueValues[Field] | undefined,
  ): void => {
    if (next === undefined || next === current[field]) return;
    values[field] = next;
    regrouped.push(field);
  };
  regroup('cycleId', parsed.cycleId);
  regroup('assigneeId', parsed.assigneeId);
  regroup('priority', parsed.priority);
  if (parsed.projectId !== undefined && parsed.projectId !== current.projectId) {
    regroup('projectId', parsed.projectId);
    if (parsed.milestoneId === undefined) {
      values.milestoneId = null;
    }
  }
  regroup('milestoneId', parsed.milestoneId);
  return regrouped;
}

interface RegroupActivityInput {
  readonly organizationId: string;
  readonly issueId: string;
  readonly actor: Actor;
  readonly syncId: number;
  readonly regrouped: readonly GroupedMoveField[];
  readonly current: IssueRow;
  readonly issue: IssueRow;
}

async function recordRegroupings(tx: Executor, input: RegroupActivityInput): Promise<void> {
  for (const field of input.regrouped) {
    const assignment =
      field === 'assigneeId' &&
      (input.current.assigneeAgentId !== null || input.issue.assigneeAgentId !== null)
        ? await assignmentActivityValues(tx, input.organizationId, input.current, input.issue)
        : undefined;
    await appendActivities(tx, [
      {
        organizationId: input.organizationId,
        issueId: input.issueId,
        actor: input.actor,
        field,
        from:
          assignment === undefined
            ? await describeValue(tx, field, input.current[field])
            : assignment.from,
        to:
          assignment === undefined
            ? await describeValue(tx, field, input.issue[field])
            : assignment.to,
        syncId: input.syncId,
      },
    ]);
  }
}

async function carryToTeam(
  executor: Executor,
  current: IssueRow,
  team: TeamRow,
  values: IssueValues,
): Promise<void> {
  const number = await allocateIssueNumber(executor, team);
  values.teamId = team.id;
  values.number = number;
  values.identifier = issueIdentifier(team.key, number);
  if (await projectFitsTeam(executor, team.id, current.projectId)) return;
  values.projectId = null;
  values.milestoneId = null;
}

interface Landing {
  readonly sortOrder: number | null;
  readonly rebalanced: IssueRow[];
}

type MoveInput = z.infer<typeof issueMoveSchema>;

async function lockMoveCycleAssignments(
  executor: Executor,
  organizationId: string,
  current: IssueRow,
  teamId: string,
  parsed: MoveInput,
): Promise<void> {
  const changingTeam = teamId !== current.teamId;
  if (parsed.cycleId === undefined && !(changingTeam && current.cycleId !== null)) return;
  await lockCycleAssignmentWorkspace(executor, organizationId);
  const teamIds = [...new Set([current.teamId, teamId])].sort();
  for (const lockedTeamId of teamIds) await lockCycleAssignmentTeam(executor, lockedTeamId);
}

async function moveValues(
  executor: Executor,
  current: IssueRow,
  team: TeamRow,
  state: Awaited<ReturnType<typeof stateOf>>,
  landing: Landing,
  now: Date,
): Promise<IssueValues> {
  const values: IssueValues = landing.sortOrder === null ? {} : { sortOrder: landing.sortOrder };
  if (team.id !== current.teamId) await carryToTeam(executor, current, team, values);
  if (state.id === current.stateId) return values;
  values.stateId = state.id;
  Object.assign(values, applyStateTimestamps(current, state.category, now));
  return values;
}

async function captureMovedIssueMembership(
  executor: Executor,
  current: IssueRow,
  issue: IssueRow,
  occurredAt: Date,
): Promise<void> {
  if (issue.cycleId === current.cycleId && issue.teamId === current.teamId) return;
  await captureCycleMembershipChange(executor, {
    issue,
    fromCycleId: current.cycleId,
    toCycleId: issue.cycleId,
    occurredAt,
    entryKind: 'added',
  });
}

async function recordMovedIssueState(
  executor: Executor,
  input: {
    readonly current: IssueRow;
    readonly state: Awaited<ReturnType<typeof stateOf>>;
    readonly organizationId: string;
    readonly issueId: string;
    readonly actor: Actor;
    readonly syncId: number;
  },
): Promise<void> {
  if (input.state.id === input.current.stateId) return;
  await appendActivities(executor, [
    {
      organizationId: input.organizationId,
      issueId: input.issueId,
      actor: input.actor,
      field: 'stateId',
      from: await describeValue(executor, 'stateId', input.current.stateId),
      to: { id: input.state.id, name: input.state.name },
      syncId: input.syncId,
    },
  ]);
}

async function landingOrder(
  executor: Transaction,
  principal: Principal,
  parsed: { beforeId: string | null; afterId: string | null },
  column: {
    readonly teamId: string;
    readonly stateId: string;
    readonly issues: Map<string, IssueRow>;
  },
  syncId: number,
): Promise<Landing> {
  if (parsed.beforeId === null && parsed.afterId === null) {
    return { sortOrder: null, rebalanced: [] };
  }

  let before = orderOf(column.issues, parsed.beforeId);
  let after = orderOf(column.issues, parsed.afterId);
  let rebalanced: IssueRow[] = [];
  if (before !== null && after !== null && Math.abs(after - before) < REBALANCE_THRESHOLD) {
    rebalanced = await rebalanceColumn(executor, principal, column, syncId);
    before = orderOf(column.issues, parsed.beforeId);
    after = orderOf(column.issues, parsed.afterId);
  }
  return { sortOrder: sortOrderBetween(before, after), rebalanced };
}

function assertExpectedMoveState(current: IssueRow, expected: IssueMoveExpected | undefined): void {
  if (expected === undefined) return;
  if (expected.stateId !== undefined && expected.stateId !== current.stateId) {
    throw conflict('Cannot undo: state was changed by another update.');
  }

  if (expected.sortOrder !== undefined && expected.sortOrder !== current.sortOrder) {
    throw conflict('Cannot undo: position was changed by another update.');
  }

  if (expected.assigneeId !== undefined && expected.assigneeId !== current.assigneeId) {
    throw conflict('Cannot undo: assignee was changed by another update.');
  }

  if (
    expected.assigneeAgentId !== undefined &&
    expected.assigneeAgentId !== current.assigneeAgentId
  ) {
    throw conflict('Cannot undo: agent assignee was changed by another update.');
  }

  if (expected.projectId !== undefined && expected.projectId !== current.projectId) {
    throw conflict('Cannot undo: project was changed by another update.');
  }

  if (expected.cycleId !== undefined && expected.cycleId !== current.cycleId) {
    throw conflict('Cannot undo: cycle was changed by another update.');
  }

  if (expected.priority !== undefined && expected.priority !== current.priority) {
    throw conflict('Cannot undo: priority was changed by another update.');
  }

  if (expected.milestoneId !== undefined && expected.milestoneId !== current.milestoneId) {
    throw conflict('Cannot undo: milestone was changed by another update.');
  }
}

async function assertMoveAssignableToTeam(
  tx: Executor,
  organizationId: string,
  teamId: string,
  parsed: MoveInput,
  current: IssueRow,
  values: IssueValues,
): Promise<void> {
  await assertAssignableToTeam(
    tx,
    organizationId,
    teamId,
    {
      cycleId: parsed.cycleId,
      projectId: parsed.projectId,
      milestoneId: parsed.milestoneId,
    },
    values.projectId === undefined ? current.projectId : values.projectId,
  );
}

export async function moveIssue(
  principal: Principal,
  issueId: string,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<MovedIssue> {
  const parsed = issueMoveSchema.parse(input);
  const statusOnly =
    parsed.stateId !== undefined &&
    parsed.teamId === undefined &&
    parsed.cycleId === undefined &&
    parsed.projectId === undefined &&
    parsed.milestoneId === undefined &&
    parsed.assigneeId === undefined &&
    parsed.assigneeAgentId === undefined &&
    parsed.priority === undefined &&
    parsed.beforeId === null &&
    parsed.afterId === null;
  let permission: Permission = 'issue:update';
  if (statusOnly && !can(principal, 'issue:update')) permission = 'issue:status:update';
  assertCan(principal, permission);

  const transact = issueWriteTransactionFor(principal, permission, writeContext);
  return await transact(async (tx, principal) => {
    const locked = await lockMoveIssues(tx, principal, issueId, parsed);
    const current = requireRow(locked.get(issueId), 'That issue does not exist.');
    assertExpectedMoveState(current, parsed.expected);

    const team = await requireTeam(principal, parsed.teamId ?? current.teamId, tx);
    const teamId = team.id;
    const state =
      parsed.stateId === undefined
        ? await stateOf(tx, current.stateId)
        : await stateOf(tx, parsed.stateId);
    if (state.teamId !== teamId) throw validationFailed('That status belongs to another team.');
    assertIssueStatusTransition(principal, current.stateId, state.id, state.category);

    const changingTeam = teamId !== current.teamId;
    if (changingTeam) {
      const reviewers = await reviewerIdsByIssue(tx, [issueId]);
      await assertReviewersCanAccessTeam(
        tx,
        principal.organizationId,
        teamId,
        reviewers.get(issueId) ?? [],
      );
    }

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);

    if (changingTeam) {
      await tx.insert(schema.issueIdentifierAlias).values({
        id: newId(),
        organizationId: principal.organizationId,
        identifier: current.identifier,
        issueId: current.id,
        syncId,
      });
    }

    const landing = await landingOrder(
      tx,
      principal,
      parsed,
      { teamId, stateId: state.id, issues: locked },
      syncId,
    );
    const rebalanced = landing.rebalanced;

    const now = new Date();
    await lockMoveCycleAssignments(tx, principal.organizationId, current, teamId, parsed);
    const values = await moveValues(tx, current, team, state, landing, now);

    await assertMemberOfWorkspace(tx, principal.organizationId, parsed.assigneeId);
    await assertMoveAssignableToTeam(tx, principal.organizationId, teamId, parsed, current, values);

    const regrouped = applyRegrouping(parsed, current, values);
    Object.assign(
      values,
      await issueAssignmentValues(tx, principal, actor, teamId, parsed, current),
    );
    if (values.assigneeUserId !== undefined && !regrouped.includes('assigneeId'))
      regrouped.push('assigneeId');

    const [moved] = await tx
      .update(schema.issue)
      .set({ ...values, updatedAt: now, syncId })
      .where(eq(schema.issue.id, issueId))
      .returning();
    const issue = requireRow(moved, 'That issue does not exist.');

    await captureMovedIssueMembership(tx, current, issue, now);

    if (changingTeam) await dropLabelsForeignToTeam(tx, principal.organizationId, issue.id, teamId);

    await recordMovedIssueState(tx, {
      current,
      state,
      organizationId: principal.organizationId,
      issueId,
      actor,
      syncId,
    });

    await recordRegroupings(tx, {
      organizationId: principal.organizationId,
      issueId,
      actor,
      syncId,
      regrouped,
      current,
      issue,
    });

    const affected = await attachIssueActors(tx, principal.organizationId, [
      issue,
      ...rebalanced.filter((row) => row.id !== issueId),
    ]);
    const decorations = await issueDecorationsByIssue(
      tx,
      affected.map((row) => row.id),
    );
    const notifications = await moveNotifications(tx, principal, actor, {
      current,
      issue,
      state,
    });

    return {
      issue: requireRow(
        affected.find((row) => row.id === issue.id),
        'That issue does not exist.',
      ),
      rebalanced: rebalanced.map((row) =>
        requireRow(
          affected.find((read) => read.id === row.id),
          'That issue does not exist.',
        ),
      ),
      actions: [
        ...(changingTeam ? [issueDepartureAction(current, syncId, actor)] : []),
        ...affected.map((row) =>
          issueAction(
            row,
            syncId,
            actor,
            'update',
            {
              labelIds: decorations.labels.get(row.id) ?? [],
              reviewerIds: decorations.reviewers.get(row.id) ?? [],
            },
            changingTeam && row.id === issue.id,
          ),
        ),
        ...notifications,
      ],
    };
  });
}

async function moveNotifications(
  tx: Executor,
  principal: Principal,
  actor: Actor,
  move: {
    readonly current: IssueRow;
    readonly issue: IssueRow;
    readonly state: {
      readonly category: string;
      readonly id: string;
      readonly name: string;
    };
  },
): Promise<SyncAction[]> {
  const responsibility = await issueResponsibilityChanges(tx, move.current, move.issue);
  if (responsibility.assigneeId !== null)
    await subscribeToIssues(tx, [{ issueId: move.issue.id, userId: responsibility.assigneeId }]);
  return await issueNotifications(tx, principal, actor, [
    {
      issue: move.issue,
      mentionHandles: [],
      ...responsibility,
      statusName: move.state.id === move.current.stateId ? null : move.state.name,
      statusCategory: move.state.id === move.current.stateId ? null : move.state.category,
    },
  ]);
}

export async function bulkUpdateIssues(
  principal: Principal,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issues: IssueReadRow[]; actions: SyncAction[] }> {
  const parsed = issueBulkUpdateSchema.parse(input);
  const permission = issueUpdatePermission(principal, parsed.patch);

  const transact = issueWriteTransactionFor(principal, permission, writeContext);
  return await transact(async (tx, principal) => {
    const results = await applyIssueUpdates(
      tx,
      principal,
      [...new Set(parsed.issueIds)],
      parsed.patch,
    );
    return {
      issues: results.map((result) => result.issue),
      actions: results.flatMap((result) => result.actions),
    };
  });
}

async function setArchived(
  principal: Principal,
  issueId: string,
  archivedAt: Date | null,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issue: IssueReadRow; actions: SyncAction[] }> {
  assertCan(principal, 'issue:update');

  const transact = issueWriteTransactionFor(principal, 'issue:update', writeContext);
  return await transact(async (tx, principal) => {
    await loadIssueForUpdate(tx, principal, issueId);

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const [updated] = await tx
      .update(schema.issue)
      .set({ archivedAt, updatedAt: new Date(), syncId })
      .where(eq(schema.issue.id, issueId))
      .returning();
    const issue = requireRow(updated, 'That issue does not exist.');

    await appendActivities(tx, [
      {
        organizationId: principal.organizationId,
        issueId,
        actor,
        field: archivedAt === null ? 'unarchived' : 'archived',
        from: null,
        to: null,
        syncId,
      },
    ]);

    const decorations = await issueDecorationsByIssue(tx, [issue.id]);
    const [readIssue] = await attachIssueActors(tx, principal.organizationId, [issue]);
    const resultIssue = requireRow(readIssue, 'That issue does not exist.');
    return {
      issue: resultIssue,
      actions: [
        issueAction(resultIssue, syncId, actor, archivedAt === null ? 'unarchive' : 'archive', {
          labelIds: decorations.labels.get(issue.id) ?? [],
          reviewerIds: decorations.reviewers.get(issue.id) ?? [],
        }),
      ],
    };
  });
}

export async function archiveIssue(
  principal: Principal,
  issueId: string,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issue: IssueReadRow; actions: SyncAction[] }> {
  return await setArchived(principal, issueId, new Date(), writeContext);
}

export async function unarchiveIssue(
  principal: Principal,
  issueId: string,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issue: IssueReadRow; actions: SyncAction[] }> {
  return await setArchived(principal, issueId, null, writeContext);
}

async function childIssueIds(
  tx: Executor,
  organizationId: string,
  parentId: string,
): Promise<string[]> {
  const children = await tx
    .select({ id: schema.issue.id })
    .from(schema.issue)
    .where(
      and(eq(schema.issue.organizationId, organizationId), eq(schema.issue.parentId, parentId)),
    );
  return children.map((child) => child.id);
}

async function lockHumanIssueDeletion(
  tx: Executor,
  principal: Principal,
  issueId: string,
): Promise<IssueRow> {
  const children = await childIssueIds(tx, principal.organizationId, issueId);
  const locked = await loadIssues(tx, principal.organizationId, [issueId, ...children]);
  const current = requireRow(locked.get(issueId), 'That issue does not exist.');
  if (!isInTeam(principal, teamScope(current))) throw notFound('That issue does not exist.');
  const currentChildren = await childIssueIds(tx, principal.organizationId, issueId);
  if (currentChildren.some((id) => !locked.has(id))) {
    throw conflict('The affected issues changed. Retry the operation.');
  }
  return current;
}

export async function deleteIssue(
  principal: Principal,
  issueId: string,
  database: Database = db,
  writeContext?: AgentIssueWriteContext,
): Promise<SyncAction[]> {
  assertCan(principal, 'issue:delete');

  const transact = issueWriteTransactionFor(principal, 'issue:delete', writeContext, database);
  return await transact(async (tx, principal) => {
    const current =
      writeContext === undefined
        ? await lockHumanIssueDeletion(tx, principal, issueId)
        : requireRow(
            (await lockAffectedIssues(tx, principal, issueId, 'delete')).get(issueId),
            'That issue does not exist.',
          );
    if (current.cycleId !== null) {
      await lockCycleAssignmentWorkspace(tx, principal.organizationId);
      await lockCycleAssignmentTeam(tx, current.teamId);
    }

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const now = new Date();
    const orphaned = await tx
      .update(schema.issue)
      .set({ parentId: null, updatedAt: now, syncId })
      .where(eq(schema.issue.parentId, issueId))
      .returning();
    if (current.cycleId !== null) {
      await captureCycleMembershipChange(tx, {
        issue: current,
        fromCycleId: current.cycleId,
        toCycleId: null,
        occurredAt: now,
        entryKind: 'added',
      });
    }
    await tx.delete(schema.issue).where(eq(schema.issue.id, issueId));

    const decorations = await issueDecorationsByIssue(
      tx,
      orphaned.map((child) => child.id),
    );

    const orphanedReads = await attachIssueActors(tx, principal.organizationId, orphaned);
    return [
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: issueScopes(current),
        action: 'delete',
        model: 'issue',
        modelId: issueId,
        data: { id: issueId, teamId: current.teamId, identifier: current.identifier },
        actor,
      }),
      ...orphanedReads.map((child) =>
        issueAction(child, syncId, actor, 'update', {
          labelIds: decorations.labels.get(child.id) ?? [],
          reviewerIds: decorations.reviewers.get(child.id) ?? [],
        }),
      ),
    ];
  });
}

const issueListSchema = issueFilterSchema
  .extend(paginationSchema.shape)
  .extend({ select: z.enum(['list', 'full']).default('list') });
export type IssueListInput = typeof issueListSchema;

const ISSUE_COLUMNS = getTableColumns(schema.issue);

const {
  description: _description,
  organizationId: _organizationId,
  stateEnteredAt: _stateEnteredAt,
  estimatePointId: _estimatePointId,
  ...listColumns
} = ISSUE_COLUMNS;

export const ISSUE_LIST_COLUMNS = listColumns;

type OrderKey = ReturnType<typeof issueListSchema.parse>['orderBy'];

interface IssueListOrdering {
  readonly expression: SQL;
  readonly descending: boolean;
  readonly cast: string;
  readonly read: (row: IssueListRow) => string | number;
}

const ORDERINGS: Record<OrderKey, IssueListOrdering> = {
  manual: {
    expression: sql`${schema.issue.sortOrder}`,
    descending: false,
    cast: 'double precision',
    read: (row) => row.sortOrder,
  },
  priority: {
    expression: sql`case when ${schema.issue.priority} = 0 then 5 else ${schema.issue.priority} end`,
    descending: false,
    cast: 'int',
    read: (row) => (row.priority === 0 ? 5 : row.priority),
  },
  created: {
    expression: sql`${schema.issue.createdAt}`,
    descending: true,
    cast: 'timestamptz',
    read: (row) => row.createdAt.toISOString(),
  },
  updated: {
    expression: sql`${schema.issue.updatedAt}`,
    descending: true,
    cast: 'timestamptz',
    read: (row) => row.updatedAt.toISOString(),
  },
  completed: {
    expression: sql`coalesce(${schema.issue.completedAt}, ${schema.issue.updatedAt})`,
    descending: true,
    cast: 'timestamptz',
    read: (row) => (row.completedAt ?? row.updatedAt).toISOString(),
  },
  due: {
    expression: sql`coalesce(${schema.issue.dueDate}, '9999-12-31')`,
    descending: false,
    cast: 'date',
    read: (row) => row.dueDate ?? '9999-12-31',
  },
  estimate: {
    expression: sql`coalesce(${schema.issue.estimate}, 9999)`,
    descending: false,
    cast: 'int',
    read: (row) => row.estimate ?? 9999,
  },
  title: {
    expression: sql`lower(${schema.issue.title})`,
    descending: false,
    cast: 'text',
    read: (row) => row.title.toLowerCase(),
  },
};

function encodeCursor(value: string | number, id: string): string {
  return Buffer.from(JSON.stringify([value, id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { value: string | number; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) throw new Error('bad cursor');
    const [value, id] = parsed as [string | number, string];
    return { value, id };
  } catch (cause) {
    throw validationFailed('That page cursor is not valid.', { cause });
  }
}

export type TrimmedIssueColumn =
  | 'organizationId'
  | 'description'
  | 'estimatePointId'
  | 'stateEnteredAt';

export type IssueListRow = Omit<IssueRow, TrimmedIssueColumn> &
  Partial<Pick<IssueRow, TrimmedIssueColumn>>;

export interface IssuePage {
  readonly issues: IssueActorRead<IssueListRow>[];
  readonly nextCursor: string | null;
}

export async function listIssues(principal: Principal, input: unknown = {}): Promise<IssuePage> {
  assertCan(principal, 'issue:read');
  const filter = issueListSchema.parse(input);
  const ordering = ORDERINGS[filter.orderBy];
  const filters = [
    buildIssueWhere(principal, {
      visibility: filter.view === 'standup' ? 'standup' : 'team',
      filter,
      now: new Date(),
    }),
  ];

  if (filter.cursor !== undefined) {
    const { value, id } = decodeCursor(filter.cursor);
    const comparison = ordering.descending ? sql`<` : sql`>`;
    filters.push(
      sql`(${ordering.expression}, ${schema.issue.id}) ${comparison} (cast(${value} as ${sql.raw(ordering.cast)}), ${id})`,
    );
  }

  const direction = ordering.descending ? desc : asc;
  const rows = await db
    .select(
      filter.view !== 'standup' && filter.select === 'full' ? ISSUE_COLUMNS : ISSUE_LIST_COLUMNS,
    )
    .from(schema.issue)
    .where(and(...filters))
    .orderBy(direction(ordering.expression), direction(schema.issue.id))
    .limit(filter.limit + 1);

  const page = await attachIssueActors(db, principal.organizationId, rows.slice(0, filter.limit));
  const last = page.at(-1);
  const nextCursor =
    rows.length > filter.limit && last !== undefined
      ? encodeCursor(ordering.read(last), last.id)
      : null;
  return {
    issues:
      filter.view === 'standup'
        ? page.map((issue) => ({
            ...issue,
            canOpen: isInTeam(principal, {
              id: issue.teamId,
              organizationId: principal.organizationId,
            }),
          }))
        : page,
    nextCursor,
  };
}

export async function getIssueCounts(
  principal: Principal,
  input: unknown = {},
): Promise<{ stateId: string; total: number }[]> {
  assertCan(principal, 'issue:read');
  const filter = issueListSchema.parse(input);
  const filters = [buildIssueWhere(principal, { visibility: 'team', filter, now: new Date() })];
  return await db
    .select({ stateId: schema.issue.stateId, total: count() })
    .from(schema.issue)
    .where(and(...filters))
    .groupBy(schema.issue.stateId);
}

export const FACET_PROPERTIES = [
  'state',
  'assignee',
  'creator',
  'priority',
  'estimate',
  'label',
  'project',
  'cycle',
  'milestone',
] as const;

export type FacetProperty = (typeof FACET_PROPERTIES)[number];

export type FacetCounts = Record<FacetProperty, Record<string, number>>;

export interface IssueSummary {
  readonly total: number;
  readonly byState: Record<string, number>;
  readonly groupTotals: Record<string, number>;
}

export interface IssueFacets {
  readonly scopeTotal: number;
  readonly facets: FacetCounts;
}

const UNSET_FACET_VALUE = UNSET_FILTER_VALUE;

type FacetTally = Record<string, number>;

function tally(rows: readonly { key: string | null; total: number }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.key ?? UNSET_FACET_VALUE] = Number(row.total);
  return counts;
}

async function facetOf(
  column: PgColumn | SQL,
  where: SQL | undefined,
): Promise<Record<string, number>> {
  const rows = await db
    .select({ key: sql<string | null>`${column}::text`, total: count() })
    .from(schema.issue)
    .where(where)
    .groupBy(column);
  return tally(rows);
}

async function labelFacet(where: SQL | undefined): Promise<Record<string, number>> {
  const [tagged, untagged] = await Promise.all([
    db
      .select({ key: sql<string | null>`${schema.issueLabel.labelId}`, total: count() })
      .from(schema.issue)
      .innerJoin(schema.issueLabel, eq(schema.issueLabel.issueId, schema.issue.id))
      .where(where)
      .groupBy(schema.issueLabel.labelId),
    db
      .select({ total: count() })
      .from(schema.issue)
      .where(
        and(
          where,
          sql`not exists (select 1 from ${schema.issueLabel} where ${schema.issueLabel.issueId} = ${schema.issue.id})`,
        ),
      ),
  ]);
  const counts = tally(tagged);
  const none = Number(untagged[0]?.total ?? 0);
  if (none > 0) counts[UNSET_FACET_VALUE] = none;
  return counts;
}

async function milestoneFacet(where: SQL | undefined): Promise<Record<string, number>> {
  const rows = await db
    .select({
      key: sql<string>`case when ${schema.issue.milestoneId} is null then ${UNSET_FACET_VALUE} else 'any' end`,
      total: count(),
    })
    .from(schema.issue)
    .where(where)
    .groupBy(sql`1`);
  return tally(rows);
}

async function participantFacet(
  where: SQL | undefined,
  workType: IssueFilterInput['workType'],
): Promise<Record<string, number>> {
  const rows = await db.execute<{ key: string; total: number }>(sql`
    select participant.key, count(distinct participant.issue_id)::int as total
    from (
      select ${schema.issue.id} as issue_id,
             coalesce(${FACET_COLUMNS.assignee()}, ${UNSET_FACET_VALUE}) as key
      from ${schema.issue}
      where ${where ?? sql`true`} and ${workType !== 'reviewing'}
      union all
      select ${schema.issue.id} as issue_id, ${schema.issueReviewer.userId} as key
      from ${schema.issue}
      inner join ${schema.issueReviewer}
        on ${schema.issueReviewer.issueId} = ${schema.issue.id}
      where ${where ?? sql`true`} and ${workType !== 'assigned'}
    ) participant
    group by participant.key
  `);
  return tally(rows);
}

const FACET_COLUMNS: Record<Exclude<FacetProperty, 'label' | 'milestone'>, () => PgColumn | SQL> = {
  state: () => schema.issue.stateId,
  assignee: () =>
    sql`case when ${schema.issue.assigneeAgentId} is not null
      then 'agent:' || ${schema.issue.assigneeAgentId}
      else coalesce(${schema.issue.assigneeUserId}, ${schema.issue.assigneeId}) end`,
  creator: () =>
    sql`case when ${schema.issue.creatorAgentId} is not null
      then 'agent:' || ${schema.issue.creatorAgentId}
      else coalesce(${schema.issue.creatorUserId}, ${schema.issue.creatorId}) end`,
  priority: () => schema.issue.priority,
  estimate: () => schema.issue.estimate,
  project: () => schema.issue.projectId,
  cycle: () => schema.issue.cycleId,
};

const COLUMN_FACETS = [
  'state',
  'assignee',
  'creator',
  'priority',
  'estimate',
  'project',
  'cycle',
] as const;

type ColumnFacet = (typeof COLUMN_FACETS)[number];

type GroupingSetRow = {
  property: string;
  key: string | null;
  total: number;
};

export function columnFacetsSql(where: SQL | undefined): SQL {
  const columns = COLUMN_FACETS.map((property) => FACET_COLUMNS[property]());
  const grouping = sql.join(
    COLUMN_FACETS.map(
      (property, index) => sql`when grouping(${columns[index]}) = 0 then ${property}::text`,
    ),
    sql` `,
  );
  const sets = sql.join(
    columns.map((column) => sql`(${column})`),
    sql`, `,
  );
  const value = sql.join(
    columns.map((column) => sql`${column}::text`),
    sql`, `,
  );
  return sql`
    select
      case ${grouping} else 'unknown' end as property,
      coalesce(${value}) as key,
      count(*)::int as total
    from ${schema.issue}
    ${where === undefined ? sql`` : sql`where ${where}`}
    group by grouping sets (${sets})
  `;
}

async function columnFacets(where: SQL | undefined): Promise<Record<ColumnFacet, FacetTally>> {
  const rows = await db.execute<GroupingSetRow>(columnFacetsSql(where));
  const counts = {} as Record<ColumnFacet, FacetTally>;
  for (const property of COLUMN_FACETS) counts[property] = {};
  for (const row of rows) {
    const bucket = counts[row.property as ColumnFacet];
    if (bucket === undefined) continue;
    bucket[row.key ?? UNSET_FACET_VALUE] = Number(row.total);
  }
  return counts;
}

async function allFacets(where: SQL | undefined): Promise<FacetCounts> {
  const [columns, label, milestone] = await Promise.all([
    columnFacets(where),
    labelFacet(where),
    milestoneFacet(where),
  ]);
  return { ...columns, label, milestone };
}

type SummaryGroupProperty = ReturnType<typeof issueSummaryQuerySchema.parse>['groupBy'];

function facetFor(
  property: SummaryGroupProperty,
  where: SQL | undefined,
  workType: IssueFilterInput['workType'],
): Promise<Record<string, number>> {
  if (property === 'participant') return participantFacet(where, workType);
  if (property === 'label') return labelFacet(where);
  if (property === 'milestone') return milestoneFacet(where);
  return facetOf(FACET_COLUMNS[property](), where);
}

export const BOARD_GROUP_PROPERTIES = [
  'state',
  'assignee',
  'creator',
  'priority',
  'estimate',
  'project',
  'cycle',
] as const;

export type BoardGroupProperty = (typeof BOARD_GROUP_PROPERTIES)[number];

export const BOARD_COLUMN_LIMIT = 25;
export const BOARD_GROUP_LIMIT = 60;

const boardSchema = issueListSchema.extend({
  groupBy: z.enum(BOARD_GROUP_PROPERTIES).default('state'),
  perGroup: z.coerce.number().int().min(1).max(100).default(BOARD_COLUMN_LIMIT),
  sortDoneByCompleted: booleanFlag(false),
});

export interface BoardGroup {
  readonly id: string;
  readonly total: number;
  readonly orderBy: OrderKey;
  readonly issues: IssueActorRead<IssueListRow>[];
  readonly nextCursor: string | null;
}

export interface BoardPage {
  readonly groups: BoardGroup[];
  readonly truncated: boolean;
}

const UNGROUPED_KEY = 'none';

function shownGroups(column: SQL.Aliased<string | null>, keys: readonly (string | null)[]): SQL {
  const named = keys.filter((key): key is string => key !== null);
  const ungrouped = keys.length > named.length;
  if (named.length === 0) return ungrouped ? isNull(column) : sql`false`;
  const inNamed = inArray(column, named);
  if (!ungrouped) return inNamed;
  return or(inNamed, isNull(column)) ?? inNamed;
}

function seatOrder(ordering: IssueListOrdering): SQL {
  const direction = sql.raw(ordering.descending ? 'desc' : 'asc');
  return sql`${ordering.expression} ${direction}, ${schema.issue.id} ${direction}`;
}

function seatOrderWithOverride(
  ordering: IssueListOrdering,
  override: IssueListOrdering,
  stateIds: readonly string[],
): SQL {
  if (stateIds.length === 0) return seatOrder(ordering);
  const overridden = inArray(schema.issue.stateId, [...stateIds]);
  const direction = sql.raw(override.descending ? 'desc' : 'asc');
  return sql`case when ${overridden} then ${override.expression} end ${direction},
             case when ${overridden} then ${schema.issue.id} end ${direction},
             ${seatOrder(ordering)}`;
}

async function completedStateIds(
  organizationId: string,
  keys: readonly (string | null)[],
): Promise<string[]> {
  const ids = keys.filter((key): key is string => key !== null);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: schema.workflowState.id })
    .from(schema.workflowState)
    .where(
      and(
        eq(schema.workflowState.organizationId, organizationId),
        eq(schema.workflowState.category, 'completed'),
        inArray(schema.workflowState.id, ids),
      ),
    );
  return rows.map((row) => row.id);
}

export async function listBoardGroups(
  principal: Principal,
  input: unknown = {},
): Promise<BoardPage> {
  assertCan(principal, 'issue:read');
  const filter = boardSchema.parse(input);
  const column = FACET_COLUMNS[filter.groupBy]();
  const matching = buildIssueWhere(principal, {
    visibility: 'team',
    filter,
    now: new Date(),
  });

  const counted = await db
    .select({ groupKey: sql<string | null>`${column}::text`, total: count() })
    .from(schema.issue)
    .where(matching)
    .groupBy(column)
    .orderBy(desc(count()))
    .limit(BOARD_GROUP_LIMIT + 1);

  const totals = counted.slice(0, BOARD_GROUP_LIMIT);
  const doneByCompleted =
    filter.sortDoneByCompleted && filter.groupBy === 'state' && filter.orderBy === 'manual'
      ? new Set(
          await completedStateIds(
            principal.organizationId,
            totals.map((row) => row.groupKey),
          ),
        )
      : new Set<string>();
  const orderOf = (key: string): OrderKey =>
    doneByCompleted.has(key) ? 'completed' : filter.orderBy;

  const ranked = db
    .select({
      ...ISSUE_LIST_COLUMNS,
      groupKey: sql<string | null>`${column}::text`.as('group_key'),
      seat: sql<number>`row_number() over (
        partition by ${column}
        order by ${seatOrderWithOverride(ORDERINGS[filter.orderBy], ORDERINGS.completed, [...doneByCompleted])}
      )`.as('seat'),
    })
    .from(schema.issue)
    .where(matching)
    .as('ranked');

  const rows =
    totals.length === 0
      ? []
      : await db
          .select()
          .from(ranked)
          .where(
            and(
              sql`${ranked.seat} <= ${filter.perGroup}`,
              shownGroups(
                ranked.groupKey,
                totals.map((row) => row.groupKey),
              ),
            ),
          )
          .orderBy(asc(ranked.seat));

  const byGroup = new Map<string, IssueActorRead<IssueListRow>[]>();
  const readRows = await attachIssueActors(db, principal.organizationId, rows);
  for (const row of readRows) {
    const { groupKey, seat: _seat, ...issue } = row;
    const key = groupKey ?? UNGROUPED_KEY;
    byGroup.set(key, [...(byGroup.get(key) ?? []), issue]);
  }

  const groups: BoardGroup[] = [];
  for (const row of totals) {
    const key = row.groupKey ?? UNGROUPED_KEY;
    const issues = byGroup.get(key) ?? [];
    const last = issues.at(-1);
    const orderBy = orderOf(key);
    groups.push({
      id: key,
      total: Number(row.total),
      orderBy,
      issues,
      nextCursor:
        Number(row.total) > issues.length && last !== undefined
          ? encodeCursor(ORDERINGS[orderBy].read(last), last.id)
          : null,
    });
  }

  return { groups, truncated: counted.length > totals.length };
}

export async function getIssueSummary(
  principal: Principal,
  input: unknown = {},
): Promise<IssueSummary> {
  assertCan(principal, 'issue:read');
  const filter = issueSummaryQuerySchema.parse(input);
  const matching = buildIssueWhere(principal, {
    visibility: filter.view === 'standup' ? 'standup' : 'team',
    filter,
    now: new Date(),
  });

  const [matchedStates, groupTotals] = await Promise.all([
    db
      .select({ stateId: schema.issue.stateId, total: count() })
      .from(schema.issue)
      .where(matching)
      .groupBy(schema.issue.stateId),
    filter.groupBy === 'state' ? null : facetFor(filter.groupBy, matching, filter.workType),
  ]);

  const byState: Record<string, number> = {};
  let total = 0;
  for (const row of matchedStates) {
    byState[row.stateId] = Number(row.total);
    total += Number(row.total);
  }

  return { total, byState, groupTotals: groupTotals ?? byState };
}

export async function getIssueFacets(
  principal: Principal,
  input: unknown = {},
): Promise<IssueFacets> {
  assertCan(principal, 'issue:read');
  const filter = issueListSchema.parse(input);
  const scope = buildIssueWhere(principal, {
    visibility: filter.view === 'standup' ? 'standup' : 'team',
    filter,
    now: new Date(),
    advancedFilter: 'omit',
  });

  const [scopeTotal, facets] = await Promise.all([
    db.select({ total: count() }).from(schema.issue).where(scope),
    allFacets(scope),
  ]);

  return { scopeTotal: Number(scopeTotal[0]?.total ?? 0), facets };
}

export async function getIssue(
  principal: Principal,
  idOrIdentifier: string,
): Promise<IssueReadRow> {
  assertCan(principal, 'issue:read');
  const parsed = parseIssueIdentifier(idOrIdentifier);
  const identifier = parsed === null ? null : issueIdentifier(parsed.prefix, parsed.number);
  const [direct] = await db
    .select()
    .from(schema.issue)
    .where(
      and(
        eq(schema.issue.organizationId, principal.organizationId),
        identifier === null
          ? eq(schema.issue.id, idOrIdentifier)
          : eq(schema.issue.identifier, identifier),
      ),
    )
    .limit(1);
  const [aliased] =
    direct !== undefined || identifier === null
      ? []
      : await db
          .select({ issue: schema.issue })
          .from(schema.issueIdentifierAlias)
          .innerJoin(schema.issue, eq(schema.issue.id, schema.issueIdentifierAlias.issueId))
          .where(
            and(
              eq(schema.issueIdentifierAlias.organizationId, principal.organizationId),
              eq(schema.issueIdentifierAlias.identifier, identifier),
              eq(schema.issue.organizationId, principal.organizationId),
            ),
          )
          .limit(1);
  const row = direct ?? aliased?.issue;
  const issue = requireRow(row, 'That issue does not exist.');
  if (!isInTeam(principal, teamScope(issue))) throw notFound('That issue does not exist.');
  const [readIssue] = await attachIssueActors(db, principal.organizationId, [issue]);
  return requireRow(readIssue, 'That issue does not exist.');
}

export async function listIssueLabels(
  principal: Principal,
  issueId: string,
): Promise<{ labelId: string }[]> {
  assertCan(principal, 'issue:read');
  await loadIssue(db, principal, issueId);
  return await db
    .select({ labelId: schema.issueLabel.labelId })
    .from(schema.issueLabel)
    .where(eq(schema.issueLabel.issueId, issueId));
}

function relationScopes(
  row: Pick<IssueRelationRow, 'issueId'>,
  source: Pick<IssueRow, 'id' | 'teamId'>,
  target: Pick<IssueRow, 'id' | 'teamId'>,
): string[] {
  const owner = row.issueId === source.id ? source : target;
  return [scopes.team(owner.teamId), scopes.issue(owner.id)];
}

export async function setRelation(
  principal: Principal,
  issueId: string,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<{ relations: IssueRelationRow[]; actions: SyncAction[] }> {
  assertCan(principal, 'issue:update');
  const parsed = issueRelationSchema.parse(input);
  if (parsed.relatedIssueId === issueId) {
    throw validationFailed('An issue cannot relate to itself.');
  }
  if (parsed.type === 'duplicate_of') {
    const result = await markAsDuplicate(
      principal,
      issueId,
      {
        survivorIssueId: parsed.relatedIssueId,
      },
      writeContext,
    );
    return { relations: result.relations, actions: result.actions };
  }
  if (parsed.type === 'duplicated_by') {
    const result = await markAsDuplicate(
      principal,
      parsed.relatedIssueId,
      {
        survivorIssueId: issueId,
      },
      writeContext,
    );
    return { relations: result.relations, actions: result.actions };
  }

  const transact = issueWriteTransactionFor(principal, 'issue:update', writeContext);
  return await transact(async (tx, principal) => {
    const { source, target } = await loadIssuesForUpdate(
      tx,
      principal,
      issueId,
      parsed.relatedIssueId,
    );

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const inverse = INVERSE_RELATION[parsed.type];

    const relations = await tx
      .insert(schema.issueRelation)
      .values([
        {
          id: newId(),
          organizationId: principal.organizationId,
          issueId: source.id,
          relatedIssueId: target.id,
          type: parsed.type,
          syncId,
        },
        {
          id: newId(),
          organizationId: principal.organizationId,
          issueId: target.id,
          relatedIssueId: source.id,
          type: inverse,
          syncId,
        },
      ])
      .onConflictDoNothing()
      .returning();

    if (relations.length > 0) {
      await appendActivities(tx, [
        {
          organizationId: principal.organizationId,
          issueId: source.id,
          actor,
          field: 'relation',
          from: null,
          to: `${parsed.type} ${target.identifier}`,
          syncId,
        },
      ]);
    }

    return {
      relations,
      actions: relations.map((row) =>
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: relationScopes(row, source, target),
          action: 'insert',
          model: 'issue_relation',
          modelId: row.id,
          data: row,
          actor,
        }),
      ),
    };
  });
}

export async function removeRelation(
  principal: Principal,
  issueId: string,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<SyncAction[]> {
  assertCan(principal, 'issue:update');
  const parsed = issueRelationSchema.parse(input);

  const transact = issueWriteTransactionFor(principal, 'issue:update', writeContext);
  return await transact(async (tx, principal) => {
    const { source, target } = await loadIssuesForUpdate(
      tx,
      principal,
      issueId,
      parsed.relatedIssueId,
    );

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const inverse = INVERSE_RELATION[parsed.type];

    const removed = await tx
      .delete(schema.issueRelation)
      .where(
        and(
          eq(schema.issueRelation.organizationId, principal.organizationId),
          or(
            and(
              eq(schema.issueRelation.issueId, issueId),
              eq(schema.issueRelation.relatedIssueId, parsed.relatedIssueId),
              eq(schema.issueRelation.type, parsed.type),
            ),
            and(
              eq(schema.issueRelation.issueId, parsed.relatedIssueId),
              eq(schema.issueRelation.relatedIssueId, issueId),
              eq(schema.issueRelation.type, inverse),
            ),
          ),
        ),
      )
      .returning();
    if (removed.length === 0) throw notFound('That relation does not exist.');

    return removed.map((row) =>
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: relationScopes(row, source, target),
        action: 'delete',
        model: 'issue_relation',
        modelId: row.id,
        data: { id: row.id, issueId: row.issueId, relatedIssueId: row.relatedIssueId },
        actor,
      }),
    );
  });
}

export async function listRelations(
  principal: Principal,
  issueId: string,
): Promise<IssueRelationRow[]> {
  assertCan(principal, 'issue:read');
  await loadIssue(db, principal, issueId);
  return await db
    .select()
    .from(schema.issueRelation)
    .where(
      and(
        eq(schema.issueRelation.organizationId, principal.organizationId),
        eq(schema.issueRelation.issueId, issueId),
      ),
    );
}

export async function getParentIssue(
  principal: Principal,
  issueId: string,
): Promise<IssueReadRow | null> {
  assertCan(principal, 'issue:read');
  const issue = await loadIssue(db, principal, issueId);
  if (issue.parentId === null) return null;
  const [row] = await db
    .select()
    .from(schema.issue)
    .where(
      and(
        eq(schema.issue.id, issue.parentId),
        eq(schema.issue.organizationId, principal.organizationId),
      ),
    )
    .limit(1);
  if (row === undefined || !isInTeam(principal, teamScope(row))) return null;
  const [readIssue] = await attachIssueActors(db, principal.organizationId, [row]);
  return requireRow(readIssue, 'That issue does not exist.');
}

export interface RelatedIssue {
  readonly id: string;
  readonly type: IssueRelationType;
  readonly issue: IssueReadRow;
}

function relationTypeOf(value: string): IssueRelationType {
  const found = ISSUE_RELATION_TYPES.find((entry) => entry === value);
  return found ?? 'related';
}

export async function listRelatedIssues(
  principal: Principal,
  issueId: string,
): Promise<RelatedIssue[]> {
  assertCan(principal, 'issue:read');
  await loadIssue(db, principal, issueId);
  const rows = await db
    .select({ relation: schema.issueRelation, related: schema.issue })
    .from(schema.issueRelation)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.issueRelation.relatedIssueId))
    .where(
      and(
        eq(schema.issueRelation.organizationId, principal.organizationId),
        eq(schema.issueRelation.issueId, issueId),
      ),
    )
    .orderBy(asc(schema.issueRelation.createdAt));

  const visible = rows.filter((row) => isInTeam(principal, teamScope(row.related)));
  const issues = await attachIssueActors(
    db,
    principal.organizationId,
    visible.map((row) => row.related),
  );
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  return visible.map((row) => ({
    id: row.relation.id,
    type: relationTypeOf(row.relation.type),
    issue: requireRow(byId.get(row.related.id), 'That issue does not exist.'),
  }));
}

export async function subscribe(
  principal: Principal,
  issueId: string,
): Promise<{ subscribed: boolean; actions: SyncAction[] }> {
  assertCan(principal, 'issue:read');

  return await db.transaction(async (tx) => {
    const current = await loadIssue(tx, principal, issueId);
    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    await subscribeUsers(tx, issueId, [principal.userId], syncId);
    return {
      subscribed: true,
      actions: [
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: [scopes.user(principal.userId)],
          action: 'insert',
          model: 'issue_subscription',
          modelId: `${issueId}:${principal.userId}`,
          data: { issueId, userId: principal.userId, identifier: current.identifier, syncId },
          actor,
        }),
      ],
    };
  });
}

export async function unsubscribe(
  principal: Principal,
  issueId: string,
): Promise<{ subscribed: boolean; actions: SyncAction[] }> {
  assertCan(principal, 'issue:read');

  return await db.transaction(async (tx) => {
    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    await tx
      .delete(schema.issueSubscription)
      .where(
        and(
          eq(schema.issueSubscription.issueId, issueId),
          eq(schema.issueSubscription.userId, principal.userId),
        ),
      );
    return {
      subscribed: false,
      actions: [
        buildSyncAction({
          syncId,
          organizationId: principal.organizationId,
          scopes: [scopes.user(principal.userId)],
          action: 'delete',
          model: 'issue_subscription',
          modelId: `${issueId}:${principal.userId}`,
          data: { issueId, userId: principal.userId, syncId },
          actor,
        }),
      ],
    };
  });
}

export async function listSubscribers(
  principal: Principal,
  issueId: string,
): Promise<{ userId: string }[]> {
  assertCan(principal, 'issue:read');
  await loadIssue(db, principal, issueId);
  return await db
    .select({ userId: schema.issueSubscription.userId })
    .from(schema.issueSubscription)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.issueSubscription.issueId))
    .where(
      and(
        eq(schema.issueSubscription.issueId, issueId),
        eq(schema.issue.organizationId, principal.organizationId),
      ),
    );
}

export interface DuplicateIssueMatch {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: {
    readonly id: string;
    readonly name: string;
    readonly category: string;
    readonly color: string;
  };
  readonly similarity: number;
}

export async function findDuplicateIssues(
  principal: Principal,
  input: unknown,
): Promise<DuplicateIssueMatch[]> {
  assertCan(principal, 'issue:read');
  const query = duplicateIssueQuerySchema.parse(input);
  const term = query.title.trim();
  if (term.length < 3) return [];

  const similarityExpr = sql<number>`similarity(${schema.issue.title}, ${term})`;

  const rows = await db
    .select({
      id: schema.issue.id,
      identifier: schema.issue.identifier,
      title: schema.issue.title,
      stateId: schema.workflowState.id,
      stateName: schema.workflowState.name,
      stateCategory: schema.workflowState.category,
      stateColor: schema.workflowState.color,
      similarity: similarityExpr,
    })
    .from(schema.issue)
    .innerJoin(schema.workflowState, eq(schema.workflowState.id, schema.issue.stateId))
    .where(
      and(
        eq(schema.issue.organizationId, principal.organizationId),
        eq(schema.issue.teamId, query.teamId),
        isNull(schema.issue.archivedAt),
        ...visibleTeamFilters(principal),
        sql`similarity(${schema.issue.title}, ${term}) >= ${DUPLICATE_SIMILARITY_THRESHOLD}`,
      ),
    )
    .orderBy(desc(similarityExpr), desc(schema.issue.createdAt), desc(schema.issue.id))
    .limit(query.limit);

  return rows.map((row) => ({
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    state: {
      id: row.stateId,
      name: row.stateName,
      category: row.stateCategory,
      color: row.stateColor,
    },
    similarity: Number(row.similarity),
  }));
}

async function removeExistingDuplicates(
  tx: Executor,
  organizationId: string,
  source: IssueRow,
  actor: Actor,
  syncId: number,
): Promise<{ actions: SyncAction[] }> {
  const existingDuplicates = await tx
    .select({
      id: schema.issueRelation.id,
      issueId: schema.issueRelation.issueId,
      relatedIssueId: schema.issueRelation.relatedIssueId,
      type: schema.issueRelation.type,
      teamId: schema.issue.teamId,
    })
    .from(schema.issueRelation)
    .innerJoin(schema.issue, eq(schema.issueRelation.issueId, schema.issue.id))
    .where(
      and(
        eq(schema.issueRelation.organizationId, organizationId),
        or(
          and(
            eq(schema.issueRelation.issueId, source.id),
            eq(schema.issueRelation.type, 'duplicate_of'),
          ),
          and(
            eq(schema.issueRelation.relatedIssueId, source.id),
            eq(schema.issueRelation.type, 'duplicated_by'),
          ),
        ),
      ),
    );

  if (existingDuplicates.length === 0) return { actions: [] };

  await tx.delete(schema.issueRelation).where(
    and(
      eq(schema.issueRelation.organizationId, organizationId),
      inArray(
        schema.issueRelation.id,
        existingDuplicates.map((row) => row.id),
      ),
    ),
  );

  const actions = existingDuplicates.map((row) =>
    buildSyncAction({
      syncId,
      organizationId,
      scopes: [scopes.team(row.teamId), scopes.issue(row.issueId)],
      action: 'delete',
      model: 'issue_relation',
      modelId: row.id,
      data: { id: row.id, issueId: row.issueId, relatedIssueId: row.relatedIssueId },
      actor,
    }),
  );

  return { actions };
}

async function transferSubscriptions(
  tx: Executor,
  organizationId: string,
  source: IssueRow,
  target: IssueRow,
  actor: Actor,
  syncId: number,
): Promise<SyncAction[]> {
  const existingSubs = await tx
    .select({ userId: schema.issueSubscription.userId })
    .from(schema.issueSubscription)
    .where(eq(schema.issueSubscription.issueId, source.id));

  const subUserIds = existingSubs.map((sub) => sub.userId);
  if (subUserIds.length === 0) return [];

  const targetReaders = await teamReaderIds(tx, organizationId, target.teamId, subUserIds);
  const allowedUserIds = subUserIds.filter((id) => targetReaders.has(id));

  if (allowedUserIds.length === 0) return [];

  await subscribeUsers(tx, target.id, allowedUserIds, syncId);

  return allowedUserIds.map((userId) =>
    buildSyncAction({
      syncId,
      organizationId,
      scopes: [scopes.user(userId)],
      action: 'insert',
      model: 'issue_subscription',
      modelId: `${target.id}:${userId}`,
      data: { issueId: target.id, userId, identifier: target.identifier, syncId },
      actor,
    }),
  );
}

async function assertSurvivorAllowed(
  executor: Executor,
  organizationId: string,
  sourceId: string,
  target: IssueRow,
): Promise<void> {
  if (target.archivedAt !== null) {
    throw validationFailed('An archived issue cannot be a survivor.');
  }

  let cursor: string | null = target.id;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (cursor === sourceId) {
      throw validationFailed(
        'An issue cannot be marked as a duplicate of an issue that duplicates it.',
      );
    }
    if (visited.has(cursor)) break;
    visited.add(cursor);

    const [row] = await executor
      .select({ relatedIssueId: schema.issueRelation.relatedIssueId })
      .from(schema.issueRelation)
      .where(
        and(
          eq(schema.issueRelation.organizationId, organizationId),
          eq(schema.issueRelation.issueId, cursor),
          eq(schema.issueRelation.type, 'duplicate_of'),
        ),
      )
      .limit(1);

    if (row === undefined) {
      cursor = null;
    } else {
      if (row.relatedIssueId === sourceId) {
        throw validationFailed(
          'An issue cannot be marked as a duplicate of an issue that duplicates it.',
        );
      }
      if (cursor === target.id) {
        throw validationFailed('A duplicate issue cannot be a survivor.');
      }
      cursor = row.relatedIssueId;
    }
  }
}

async function loadIssuesForUpdate(
  tx: Executor,
  principal: Principal,
  sourceId: string,
  targetId: string,
): Promise<{ source: IssueRow; target: IssueRow }> {
  const [firstId, secondId] = sourceId < targetId ? [sourceId, targetId] : [targetId, sourceId];
  const firstIssue = await loadIssueForUpdate(tx, principal, firstId);
  const secondIssue = await loadIssueForUpdate(tx, principal, secondId);
  return {
    source: sourceId === firstId ? firstIssue : secondIssue,
    target: targetId === firstId ? firstIssue : secondIssue,
  };
}

async function affectedIssueIds(
  tx: Executor,
  organizationId: string,
  issueId: string,
  operation: 'delete' | 'duplicate',
): Promise<string[]> {
  const relations = await tx
    .select({
      issueId: schema.issueRelation.issueId,
      relatedIssueId: schema.issueRelation.relatedIssueId,
    })
    .from(schema.issueRelation)
    .where(
      and(
        eq(schema.issueRelation.organizationId, organizationId),
        operation === 'delete'
          ? or(
              eq(schema.issueRelation.issueId, issueId),
              eq(schema.issueRelation.relatedIssueId, issueId),
            )
          : or(
              and(
                eq(schema.issueRelation.issueId, issueId),
                eq(schema.issueRelation.type, 'duplicate_of'),
              ),
              and(
                eq(schema.issueRelation.relatedIssueId, issueId),
                eq(schema.issueRelation.type, 'duplicated_by'),
              ),
            ),
      ),
    );
  const children =
    operation === 'delete'
      ? await tx
          .select({ id: schema.issue.id })
          .from(schema.issue)
          .where(eq(schema.issue.parentId, issueId))
      : [];
  return [
    ...children.map((child) => child.id),
    ...relations.flatMap((relation) => [relation.issueId, relation.relatedIssueId]),
  ];
}

async function lockAffectedIssues(
  tx: Executor,
  principal: Principal,
  issueId: string,
  operation: 'delete' | 'duplicate',
  additionalIssueIds: readonly string[] = [],
): Promise<Map<string, IssueRow>> {
  const affectedIds = await affectedIssueIds(tx, principal.organizationId, issueId, operation);
  const locked = new Map<string, IssueRow>();
  for (const id of [...new Set([issueId, ...additionalIssueIds, ...affectedIds])].sort()) {
    locked.set(id, await loadIssueForUpdate(tx, principal, id));
  }
  const currentIds = await affectedIssueIds(tx, principal.organizationId, issueId, operation);
  if (currentIds.some((id) => !locked.has(id))) {
    throw conflict('The affected issues changed. Retry the operation.');
  }
  return locked;
}

async function loadDuplicateIssuesForUpdate(
  tx: Executor,
  principal: Principal,
  sourceId: string,
  targetId: string,
  writeContext: AgentIssueWriteContext | undefined,
): Promise<{ source: IssueRow; target: IssueRow }> {
  if (writeContext === undefined) return loadIssuesForUpdate(tx, principal, sourceId, targetId);
  const affected = await lockAffectedIssues(tx, principal, sourceId, 'duplicate', [targetId]);
  return {
    source: requireRow(affected.get(sourceId), 'That issue does not exist.'),
    target: requireRow(affected.get(targetId), 'That issue does not exist.'),
  };
}

async function assertSourceAllowed(
  tx: Executor,
  organizationId: string,
  sourceId: string,
): Promise<void> {
  const [sourceHasDuplicates] = await tx
    .select()
    .from(schema.issueRelation)
    .where(
      and(
        eq(schema.issueRelation.organizationId, organizationId),
        eq(schema.issueRelation.issueId, sourceId),
        eq(schema.issueRelation.type, 'duplicated_by'),
      ),
    )
    .limit(1);

  if (sourceHasDuplicates !== undefined) {
    throw validationFailed('An issue with duplicates cannot be marked as a duplicate.');
  }
}

export async function markAsDuplicate(
  principal: Principal,
  issueId: string,
  input: unknown,
  writeContext?: AgentIssueWriteContext,
): Promise<{ issue: IssueReadRow; relations: IssueRelationRow[]; actions: SyncAction[] }> {
  assertCan(principal, 'issue:update');
  const parsed = issueMarkDuplicateSchema.parse(input);
  if (parsed.survivorIssueId === issueId) {
    throw validationFailed('An issue cannot be marked as a duplicate of itself.');
  }

  const transact = issueWriteTransactionFor(principal, 'issue:update', writeContext);
  return await transact(async (tx, principal) => {
    const { source, target } = await loadDuplicateIssuesForUpdate(
      tx,
      principal,
      issueId,
      parsed.survivorIssueId,
      writeContext,
    );

    const [existingDuplicateOf] = await tx
      .select()
      .from(schema.issueRelation)
      .where(
        and(
          eq(schema.issueRelation.organizationId, principal.organizationId),
          eq(schema.issueRelation.issueId, source.id),
          eq(schema.issueRelation.type, 'duplicate_of'),
        ),
      )
      .limit(1);

    if (
      source.canceledAt !== null &&
      existingDuplicateOf !== undefined &&
      existingDuplicateOf.relatedIssueId === target.id
    ) {
      const [issue] = await attachIssueActors(tx, principal.organizationId, [source]);
      return {
        issue: requireRow(issue, 'That issue does not exist.'),
        relations: [existingDuplicateOf],
        actions: [],
      };
    }

    await assertSurvivorAllowed(tx, principal.organizationId, source.id, target);
    await assertSourceAllowed(tx, principal.organizationId, source.id);

    const canceledStates = await tx
      .select()
      .from(schema.workflowState)
      .where(
        and(
          eq(schema.workflowState.teamId, source.teamId),
          eq(schema.workflowState.category, 'canceled'),
        ),
      )
      .orderBy(asc(schema.workflowState.position));

    const canceledState =
      canceledStates.find((state) => state.name.toLowerCase() === 'duplicate') ?? canceledStates[0];

    if (canceledState === undefined) {
      throw validationFailed('The team has no canceled status.');
    }

    const syncId = await nextSyncId(tx);
    const actor = await issueMutationActor(tx, principal);
    const now = new Date();

    const { actions: oldRelationDeleteActions } = await removeExistingDuplicates(
      tx,
      principal.organizationId,
      source,
      actor,
      syncId,
    );

    const relations = await tx
      .insert(schema.issueRelation)
      .values([
        {
          id: newId(),
          organizationId: principal.organizationId,
          issueId: source.id,
          relatedIssueId: target.id,
          type: 'duplicate_of',
          syncId,
        },
        {
          id: newId(),
          organizationId: principal.organizationId,
          issueId: target.id,
          relatedIssueId: source.id,
          type: 'duplicated_by',
          syncId,
        },
      ])
      .onConflictDoNothing()
      .returning();

    const stateChanged = source.stateId !== canceledState.id;
    let updatedIssue = source;
    let sourceState: { id: string; name: string } | undefined;
    if (stateChanged) {
      const [sourceStateRow] = await tx
        .select({ id: schema.workflowState.id, name: schema.workflowState.name })
        .from(schema.workflowState)
        .where(eq(schema.workflowState.id, source.stateId))
        .limit(1);
      sourceState = sourceStateRow;

      const [updatedRow] = await tx
        .update(schema.issue)
        .set({
          stateId: canceledState.id,
          ...stateTimestamps('canceled', now),
          updatedAt: now,
          syncId,
        })
        .where(
          and(
            eq(schema.issue.id, source.id),
            eq(schema.issue.organizationId, principal.organizationId),
          ),
        )
        .returning();
      if (updatedRow !== undefined) {
        updatedIssue = updatedRow;
      }
    }

    const statusNotifications = stateChanged
      ? await issueNotifications(tx, principal, actor, [
          {
            issue: updatedIssue,
            mentionHandles: [],
            assigneeId: null,
            statusName: canceledState.name,
          },
        ])
      : [];

    const subActions = await transferSubscriptions(
      tx,
      principal.organizationId,
      source,
      target,
      actor,
      syncId,
    );

    const activitiesToAppend: Parameters<typeof appendActivities>[1][number][] = [
      {
        organizationId: principal.organizationId,
        issueId: source.id,
        actor,
        field: 'relation',
        from: null,
        to: `duplicate_of ${target.identifier}`,
        syncId,
      },
      {
        organizationId: principal.organizationId,
        issueId: target.id,
        actor,
        field: 'relation',
        from: null,
        to: `duplicated_by ${source.identifier}`,
        syncId,
      },
    ];

    if (stateChanged) {
      activitiesToAppend.push({
        organizationId: principal.organizationId,
        issueId: source.id,
        actor,
        field: 'stateId',
        from: sourceState ?? source.stateId,
        to: { id: canceledState.id, name: canceledState.name },
        syncId,
      });
    }

    await appendActivities(tx, activitiesToAppend);

    const relationActions = relations.map((row) =>
      buildSyncAction({
        syncId,
        organizationId: principal.organizationId,
        scopes: relationScopes(row, source, target),
        action: 'insert',
        model: 'issue_relation',
        modelId: row.id,
        data: row,
        actor,
      }),
    );

    const decorations = await issueDecorationsByIssue(tx, [updatedIssue.id]);
    const [readIssue] = await attachIssueActors(tx, principal.organizationId, [updatedIssue]);
    const resultIssue = requireRow(readIssue, 'That issue does not exist.');
    const updatedIssueAction = issueAction(resultIssue, syncId, actor, 'update', {
      labelIds: decorations.labels.get(updatedIssue.id) ?? [],
      reviewerIds: decorations.reviewers.get(updatedIssue.id) ?? [],
    });

    return {
      issue: resultIssue,
      relations,
      actions: [
        updatedIssueAction,
        ...relationActions,
        ...subActions,
        ...oldRelationDeleteActions,
        ...statusNotifications,
      ],
    };
  });
}
