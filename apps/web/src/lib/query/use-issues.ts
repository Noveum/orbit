'use client';

import type { IssueOrdering } from '@orbit/shared/filters';
import { decodeFilter, hasCurrentSprintFilter } from '@orbit/shared/filters';
import { sortOrderBetween } from '@orbit/shared/utils';
import type {
  IssueActor,
  IssueExpectedProperties,
  IssueMoveExpected,
} from '@orbit/shared/validators';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useToast } from '@/components/ui/toast.tsx';
import {
  getTabUndoStack,
  nextActionSequence,
  type PropertyUndoEntry,
  recordTabPropertyChange,
} from '@/features/issues/use-issue-property-undo.ts';
import { apiFetch, messageOf } from './fetcher.ts';
import {
  issueMutationListRevisionGeneration,
  issueMutationRevisionGeneration as issueRevisionGeneration,
  replayIssueActorProfiles,
} from './issue-actor-cache.ts';
import { humanIssueActor, resolveIssueActor } from './issue-actors.ts';
import {
  issueCacheRevisionGeneration,
  issueDeletionGeneration,
  issueListRevisionGeneration,
  issueQueryResetMarks,
  issueQueryWasReset,
  recordIssueDeletions,
  recordIssueListRevisions,
  recordIssueRevisions,
} from './issue-cache-generation.ts';
import {
  ALL_ISSUES_QUERY,
  allIssuesSearch,
  assignedSearch,
  boardSearch,
  columnParamFor,
  columnSearch,
  cycleIssuesSearch,
  DEFAULT_ISSUE_QUERY,
  EMPTY_ISSUE_SCOPE,
  groupColumnSearch,
  ISSUE_PAGE_SIZE,
  type IssueQuery,
  issueSearch,
  projectIssuesSearch,
} from './issue-search.ts';
import {
  BOARD_ROOT,
  BOOTSTRAP_ROOT,
  ISSUE_FACETS_ROOT,
  ISSUE_RELATIONS_ROOT,
  ISSUE_ROOT,
  ISSUE_SUMMARY_ROOT,
  ISSUES_ROOT,
  queryKeys,
} from './keys.ts';
import type {
  BoardPage,
  Bootstrap,
  Issue,
  IssueCounts,
  IssueDetail,
  IssueFacets,
  IssuePage,
  IssueRelation,
  IssueSummary,
} from './schemas.ts';
import {
  boardPageSchema,
  bootstrapSchema,
  issueCountsSchema,
  issueDeletedSchema,
  issueDetailSchema,
  issueEnvelopeSchema,
  issueFacetsSchema,
  issueListSchema,
  issueMoveResultSchema,
  issueSummarySchema,
} from './schemas.ts';
import type { IssuePages } from './sync.ts';
import {
  admitsNewRows,
  applyIssueDetailDelta,
  applyIssueRowDelta,
  belongsInList,
  flattenIssuePages,
  isGroupColumn,
  mapIssuePages,
  searchOf,
  sortForSearch,
  withoutIssues,
  withoutSubIssue,
} from './sync.ts';

export type { Issue, IssueQuery };
export {
  ALL_ISSUES_QUERY,
  allIssuesSearch,
  assignedSearch,
  columnSearch,
  DEFAULT_ISSUE_QUERY,
  EMPTY_ISSUE_SCOPE,
  ISSUE_PAGE_SIZE,
  issueSearch,
};

export function bootstrapQueryOptions(teamKey: string | null) {
  return {
    queryKey: queryKeys.bootstrap(teamKey),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Bootstrap> =>
      await apiFetch(
        teamKey === null ? '/api/bootstrap' : `/api/bootstrap?team=${encodeURIComponent(teamKey)}`,
        bootstrapSchema,
        { signal },
      ),
    staleTime: 60_000,
    refetchInterval: 60_000,
  };
}

export function useBootstrap(teamKey: string | null) {
  return useQuery(bootstrapQueryOptions(teamKey));
}

async function fetchIssuePage(
  search: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<IssuePage> {
  const url =
    cursor === null
      ? `/api/issues?${search}`
      : `/api/issues?${search}&cursor=${encodeURIComponent(cursor)}`;
  return await apiFetch(url, issueListSchema, { signal });
}

export function currentSprintRefetchInterval(search: string): number | false {
  return hasCurrentSprintFilter(decodeFilter(new URLSearchParams(search).get('filter') ?? ''))
    ? 60_000
    : false;
}

function pagedIssueOptions(queryKey: QueryKey, search: string) {
  return {
    queryKey,
    refetchInterval: currentSprintRefetchInterval(search),
    queryFn: async ({
      pageParam,
      signal,
    }: {
      pageParam: string | null;
      signal: AbortSignal;
    }): Promise<IssuePage> => await fetchIssuePage(search, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: IssuePage): string | null => last.nextCursor,
  };
}

function standupRefreshInterval(search: string): number | false {
  return new URLSearchParams(search).get('view') === 'standup' ? 30_000 : false;
}

const PREFETCH_STALE_MS = 30_000;
const FACETS_STALE_MS = 60_000;

export function issuesQueryOptions(teamId: string, query: IssueQuery = DEFAULT_ISSUE_QUERY) {
  const search = issueSearch(teamId, query);
  return pagedIssueOptions(queryKeys.issues(teamId, search), search);
}

export function issueSummaryQueryOptions(search: string, enabled = true) {
  return {
    queryKey: queryKeys.issueSummary(search),
    refetchInterval: standupRefreshInterval(search) || currentSprintRefetchInterval(search),
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<IssueSummary> =>
      await apiFetch(`/api/issues/summary?${search}`, issueSummarySchema, { signal }),
  };
}

export function useIssueSummary(search: string, enabled = true) {
  return useQuery(issueSummaryQueryOptions(search, enabled));
}

export function issueFacetsQueryOptions(search: string, enabled = true) {
  return {
    queryKey: queryKeys.issueFacets(search),
    refetchInterval: standupRefreshInterval(search) || FACETS_STALE_MS,
    enabled,
    placeholderData: keepPreviousData,
    staleTime: FACETS_STALE_MS,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<IssueFacets> =>
      await apiFetch(`/api/issues/facets?${search}`, issueFacetsSchema, { signal }),
  };
}

export function useIssueFacets(search: string, enabled = true) {
  return useQuery(issueFacetsQueryOptions(search, enabled));
}

function seedPages(seed: readonly Issue[] | undefined): IssuePages | undefined {
  if (seed === undefined || seed.length === 0) return undefined;
  return { pages: [{ issues: [...seed], nextCursor: null }], pageParams: [null] };
}

export function useIssues(
  teamId: string | null,
  seed: readonly Issue[] | undefined,
  query: IssueQuery = DEFAULT_ISSUE_QUERY,
) {
  const options = issuesQueryOptions(teamId ?? 'none', query);
  return useInfiniteQuery({
    ...options,
    enabled: teamId !== null,
    select: flattenIssuePages,
    placeholderData: seedPages(seed) ?? keepPreviousData,
  });
}

export const BOARD_SEED_STALE_MS = 15_000;

export interface BoardColumnKey {
  readonly query: IssueQuery;
  readonly groupBy: string;
  readonly scope: Readonly<Record<string, string>>;
}

export function columnScopeKey(scope: Readonly<Record<string, string>>): string {
  return scope['teamId'] ?? scope['projectId'] ?? 'workspace';
}

export function useColumnIssues(
  column: BoardColumnKey,
  groupId: string,
  ordering: IssueOrdering,
  enabled: boolean,
) {
  const search = groupColumnSearch(
    { ...column.query, orderBy: ordering },
    column.groupBy,
    groupId,
    column.scope,
  );
  return useInfiniteQuery({
    ...pagedIssueOptions(queryKeys.issues(columnScopeKey(column.scope), search), search),
    enabled: enabled && search.length > 0,
    select: flattenIssuePages,
    staleTime: BOARD_SEED_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

export function seedBoardColumns(
  client: QueryClient,
  column: BoardColumnKey,
  page: BoardPage,
  fetchedAt: number,
  revision = issueCacheRevisionGeneration(client),
): void {
  if (issueCacheRevisionGeneration(client) !== revision) return;
  for (const group of page.groups) {
    const search = groupColumnSearch(
      { ...column.query, orderBy: group.orderBy },
      column.groupBy,
      group.id,
      column.scope,
    );
    if (search.length === 0) continue;
    const key = queryKeys.issues(columnScopeKey(column.scope), search);
    const held = client.getQueryState(key);
    if (held !== undefined && held.data !== undefined && held.dataUpdatedAt >= fetchedAt) continue;
    client.setQueryData<IssuePages>(key, {
      pages: [{ issues: [...group.issues], nextCursor: group.nextCursor }],
      pageParams: [null],
    });
  }
}

export function useBoardPage(
  column: BoardColumnKey,
  sortDoneByCompleted: boolean,
  enabled: boolean,
) {
  const client = useQueryClient();
  const search = boardSearch(
    column.query,
    column.groupBy,
    column.scope,
    undefined,
    sortDoneByCompleted,
  );

  return useQuery({
    queryKey: queryKeys.boardPage(search),
    refetchInterval: currentSprintRefetchInterval(search),
    enabled: enabled && columnParamFor(column.groupBy) !== null,
    staleTime: BOARD_SEED_STALE_MS,
    queryFn: async ({ signal }): Promise<BoardPage> => {
      const fetchedAt = Date.now();
      const revision = issueCacheRevisionGeneration(client);
      const page = await apiFetch(`/api/issues/board?${search}`, boardPageSchema, { signal });
      seedBoardColumns(client, column, page, fetchedAt, revision);
      return page;
    },
  });
}

export function useProjectIssues(
  projectId: string | null,
  query: IssueQuery = { ...DEFAULT_ISSUE_QUERY, orderBy: 'updated' },
) {
  const search = projectId === null ? '' : projectIssuesSearch(projectId, query);
  return useInfiniteQuery({
    ...pagedIssueOptions(queryKeys.projectIssues(projectId ?? 'none', search), search),
    enabled: projectId !== null,
    select: flattenIssuePages,
    placeholderData: keepPreviousData,
  });
}

export function useCycleIssues(
  cycleId: string | null,
  query: IssueQuery = { ...DEFAULT_ISSUE_QUERY, orderBy: 'manual' },
) {
  const search = cycleId === null ? '' : cycleIssuesSearch(cycleId, query);
  return useInfiniteQuery({
    ...pagedIssueOptions(queryKeys.cycleIssues(cycleId ?? 'none', search), search),
    enabled: cycleId !== null,
    select: flattenIssuePages,
    placeholderData: keepPreviousData,
  });
}

export function useAssignedIssues(userId: string | null, query?: IssueQuery) {
  const search = userId === null ? '' : assignedSearch(userId, query);
  return useInfiniteQuery({
    ...pagedIssueOptions(queryKeys.assignedIssues(userId ?? 'none', search), search),
    enabled: userId !== null,
    select: flattenIssuePages,
    placeholderData: keepPreviousData,
  });
}

export function useAllIssues(
  query: IssueQuery = ALL_ISSUES_QUERY,
  scope: Readonly<Record<string, string>> = EMPTY_ISSUE_SCOPE,
  enabled = true,
) {
  const search = allIssuesSearch(query, scope);
  return useInfiniteQuery({
    ...pagedIssueOptions(queryKeys.allIssues(search), search),
    refetchInterval: standupRefreshInterval(search),
    enabled,
    select: flattenIssuePages,
    placeholderData: keepPreviousData,
  });
}

export function useIssueCounts(teamId: string | null) {
  const search = teamId === null ? '' : `teamId=${encodeURIComponent(teamId)}`;
  return useQuery({
    queryKey: queryKeys.issueCounts(search),
    enabled: teamId !== null,
    queryFn: async ({ signal }): Promise<IssueCounts> =>
      await apiFetch(`/api/issues/counts?${search}`, issueCountsSchema, { signal }),
  });
}

export function issueDetailQueryOptions(identifier: string) {
  return {
    queryKey: queryKeys.issue(identifier),
    staleTime: PREFETCH_STALE_MS,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<IssueDetail> =>
      await apiFetch(`/api/issues/${encodeURIComponent(identifier)}`, issueDetailSchema, {
        signal,
      }),
  };
}

export function previewDetail(issue: Issue): IssueDetail {
  return {
    issue,
    descriptionHtml: '',
    activity: [],
    activityCursor: null,
    subIssues: [],
    parent: null,
    subscribed: false,
    attachments: [],
  };
}

export function useIssueDetail(identifier: string, known?: Issue) {
  const placeholder = useMemo(
    () => (known === undefined ? undefined : previewDetail(known)),
    [known],
  );
  return useQuery({
    ...issueDetailQueryOptions(identifier),
    ...(placeholder === undefined ? {} : { placeholderData: placeholder }),
  });
}

export function usePrefetchIssueDetail() {
  const client = useQueryClient();
  return useCallback(
    (identifier: string) => {
      client.prefetchQuery(issueDetailQueryOptions(identifier)).catch(() => undefined);
    },
    [client],
  );
}

export interface IssuePatch {
  readonly title?: string;
  readonly description?: string;
  readonly stateId?: string;
  readonly priority?: number;
  readonly assigneeId?: string | null;
  readonly reviewerIds?: readonly string[];
  readonly projectId?: string | null;
  readonly milestoneId?: string | null;
  readonly cycleId?: string | null;
  readonly parentId?: string | null;
  readonly dueDate?: string | null;
  readonly estimate?: number | null;
  readonly labelIds?: readonly string[];
  readonly expected?: IssueExpectedProperties;
}

function reconcile(
  search: string,
  issues: readonly Issue[],
  next: Issue,
  admitNew = false,
): readonly Issue[] {
  const index = issues.findIndex((issue) => issue.id === next.id);
  const current = issues[index];
  if (current !== undefined && current.syncId > next.syncId) return issues;
  if (!belongsInList(search, next)) {
    return index === -1 ? issues : issues.filter((issue) => issue.id !== next.id);
  }
  if (index !== -1) {
    const copy = [...issues];
    copy[index] = next;
    return sortForSearch(search, copy);
  }
  if (!(admitNew || admitsNewRows(search))) return issues;
  return sortForSearch(search, [...issues, next]);
}

export type AuthoritativeCachedIssue =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'found'; readonly issue: Issue };

export function authoritativeCachedIssue(
  client: QueryClient,
  issueId: string,
): AuthoritativeCachedIssue {
  const occurrences = client
    .getQueriesData<IssuePages>({ queryKey: [ISSUES_ROOT] })
    .flatMap(([, pages]) =>
      pages === undefined ? [] : flattenIssuePages(pages).filter((issue) => issue.id === issueId),
    );
  const newestSyncId = occurrences.reduce(
    (newest, issue) => Math.max(newest, issue.syncId),
    Number.NEGATIVE_INFINITY,
  );
  const newest = occurrences.filter((issue) => issue.syncId === newestSyncId);
  const issue = newest[0];
  if (issue === undefined) return { kind: 'missing' };
  const heads = new Set(newest.map(issueFingerprint));
  return heads.size === 1 ? { kind: 'found', issue } : { kind: 'ambiguous' };
}

function issueFromPages(pages: IssuePages | undefined, issueId: string): Issue | undefined {
  return pages === undefined
    ? undefined
    : flattenIssuePages(pages).find((issue) => issue.id === issueId);
}

function actorFingerprint(
  actor: IssueActor | null | undefined,
): readonly unknown[] | null | string {
  if (actor === undefined) return 'missing';
  if (actor === null) return null;
  return [actor.type, actor.id, actor.name, actor.avatar, actor.deleted];
}

function issueFingerprint(issue: Issue): string {
  return (
    JSON.stringify([
      issue.id,
      issue.teamId,
      issue.number,
      issue.identifier,
      issue.title,
      issue.stateId,
      issue.priority,
      issue.creatorId,
      issue.assigneeId,
      issue.creatorUserId,
      issue.creatorAgentId,
      issue.assigneeUserId,
      issue.assigneeAgentId,
      issue.ownerUserId,
      actorFingerprint(issue.creator),
      actorFingerprint(issue.assignee),
      actorFingerprint(issue.owner),
      [...(issue.reviewerIds ?? [])].sort(),
      issue.projectId,
      issue.milestoneId,
      issue.cycleId,
      issue.parentId,
      issue.estimate,
      issue.dueDate,
      issue.sortOrder,
      issue.startedAt,
      issue.completedAt,
      issue.canceledAt,
      issue.syncId,
      issue.createdAt,
      issue.updatedAt,
      issue.archivedAt,
      [...issue.labelIds].sort(),
    ]) ?? ''
  );
}

function restoreIssueInPages(
  pages: IssuePages,
  search: string,
  issueId: string,
  before: Issue | undefined,
): IssuePages {
  return mapIssuePages(pages, (issues) => {
    const current = issues.find((issue) => issue.id === issueId);
    if (before === undefined && current === undefined) return issues;
    const without = current === undefined ? issues : issues.filter((issue) => issue.id !== issueId);
    return before === undefined ? without : reconcile(search, without, before, true);
  });
}

function filteredListsHolding(
  client: QueryClient,
  moved: readonly Issue[],
): { key: QueryKey; held: boolean }[] {
  const ids = new Set(moved.map((issue) => issue.id));
  return client
    .getQueriesData<IssuePages>({ queryKey: [ISSUES_ROOT] })
    .filter(([key]) => !admitsNewRows(searchOf(key)))
    .map(([key, pages]) => ({
      key,
      held: pages !== undefined && flattenIssuePages(pages).some((issue) => ids.has(issue.id)),
    }));
}

function filteredIssueListKeys(client: QueryClient): QueryKey[] {
  return client
    .getQueryCache()
    .findAll({ queryKey: [ISSUES_ROOT] })
    .flatMap((query) => (admitsNewRows(searchOf(query.queryKey)) ? [] : [query.queryKey]));
}

function issueListKeys(client: QueryClient): QueryKey[] {
  return client
    .getQueryCache()
    .findAll({ queryKey: [ISSUES_ROOT] })
    .map((query) => query.queryKey);
}

const ISSUE_SETTLEMENT_ATTEMPTS = 3;

async function refreshIssueListsUntilStable(
  client: QueryClient,
  initialKeys: readonly QueryKey[],
  issueIds: readonly string[],
  refetchAll: boolean,
  expandFiltered: boolean,
): Promise<void> {
  let keys = [...initialKeys];
  for (let attempt = 0; attempt < ISSUE_SETTLEMENT_ATTEMPTS && keys.length > 0; attempt += 1) {
    const listRevisions = keys.map((key) => issueListRevisionGeneration(client, key));
    const issueRevisions = issueIds.map((issueId) => issueRevisionGeneration(client, issueId));
    await Promise.all(
      keys.map((key) =>
        client
          .invalidateQueries(
            refetchAll ? { queryKey: key, exact: true, refetchType: 'all' } : { queryKey: key },
          )
          .catch(() => undefined),
      ),
    );
    const changedKeys = keys.filter(
      (key, index) => issueListRevisionGeneration(client, key) !== listRevisions[index],
    );
    const issueChanged = issueIds.some(
      (issueId, index) => issueRevisionGeneration(client, issueId) !== issueRevisions[index],
    );
    if (changedKeys.length === 0 && !issueChanged) return;
    if (issueChanged) {
      keys = expandFiltered ? filteredIssueListKeys(client) : keys;
    } else keys = changedKeys;
    if (attempt !== ISSUE_SETTLEMENT_ATTEMPTS - 1) continue;
    for (const key of keys) {
      client
        .invalidateQueries(
          refetchAll
            ? { queryKey: key, exact: true, refetchType: 'all' }
            : { queryKey: key, exact: true },
        )
        .catch(() => undefined);
    }
  }
}

async function settleFilteredLists(
  client: QueryClient,
  moved: readonly Issue[],
  before: readonly { key: QueryKey; held: boolean }[],
): Promise<void> {
  const keys: QueryKey[] = [];
  for (const { key, held } of before) {
    const search = searchOf(key);
    const belongsNow = moved.some((issue) => belongsInList(search, issue));
    if (!(held || belongsNow)) continue;
    keys.push(key);
  }
  await refreshIssueListsUntilStable(
    client,
    keys,
    moved.map((issue) => issue.id),
    false,
    true,
  );
}

export function staleBoardPages(client: QueryClient): void {
  client.invalidateQueries({ queryKey: [BOARD_ROOT], refetchType: 'none' }).catch(() => undefined);
}

function eachIssueList(
  client: QueryClient,
  filters: { queryKey: QueryKey },
  update: (issues: readonly Issue[], search: string) => readonly Issue[],
): void {
  for (const [key] of client.getQueriesData<IssuePages>(filters)) {
    const search = searchOf(key);
    client.setQueryData<IssuePages>(key, (current) =>
      current === undefined ? current : mapIssuePages(current, (issues) => update(issues, search)),
    );
  }
}

function placeIssue(client: QueryClient, next: Issue, settle = true): void {
  const before = filteredListsHolding(client, [next]);
  eachIssueList(client, { queryKey: [ISSUES_ROOT] }, (issues, search) =>
    reconcile(search, issues, next),
  );
  recordIssueRevisions(client, [next.id]);
  if (settle) settleFilteredLists(client, [next], before).catch(() => undefined);
}

function placeMovedIssue(client: QueryClient, next: Issue): void {
  eachIssueList(client, { queryKey: [ISSUES_ROOT] }, (issues, search) =>
    reconcile(search, issues, next, isGroupColumn(search, next)),
  );
  recordIssueRevisions(client, [next.id]);
}

async function settleIssueOccurrences(client: QueryClient, issue: Issue): Promise<void> {
  const action = { data: { ...issue } };
  const fetchingKeys = client
    .getQueryCache()
    .findAll()
    .flatMap((query) => {
      if (query.state.fetchStatus === 'idle') return [];
      if (query.queryKey[0] === ISSUE_ROOT) {
        const detail = query.state.data as IssueDetail | undefined;
        const related =
          detail?.parent?.id === issue.id ||
          detail?.subIssues.some((child) => child.id === issue.id);
        return related ? [query.queryKey] : [];
      }
      if (query.queryKey[0] !== ISSUE_RELATIONS_ROOT) return [];
      const relations = query.state.data as readonly IssueRelation[] | undefined;
      return relations?.some((relation) => relation.issue.id === issue.id) ? [query.queryKey] : [];
    });
  await Promise.allSettled(
    fetchingKeys.map((key) =>
      key[0] === ISSUE_ROOT
        ? cancelIssueQueries(client, { queryKey: key, exact: true })
        : client.cancelQueries({ queryKey: key, exact: true }),
    ),
  );
  for (const [key, detail] of client.getQueriesData<IssueDetail>({ queryKey: [ISSUE_ROOT] })) {
    if (detail === undefined) continue;
    const next = applyIssueDetailDelta(detail, action);
    if (next !== detail) client.setQueryData(key, next);
  }
  for (const [key, relations] of client.getQueriesData<readonly IssueRelation[]>({
    queryKey: [ISSUE_RELATIONS_ROOT],
  })) {
    if (relations === undefined) continue;
    const next = relations.map((relation) => {
      const updated = applyIssueRowDelta(relation.issue, action);
      return updated === relation.issue ? relation : { ...relation, issue: updated };
    });
    if (next.some((relation, index) => relation !== relations[index]))
      client.setQueryData(key, next);
  }
  for (const key of fetchingKeys)
    client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined);
}

async function placeIssues(client: QueryClient, moved: readonly Issue[]): Promise<void> {
  const before = filteredListsHolding(client, moved);
  eachIssueList(client, { queryKey: [ISSUES_ROOT] }, (issues, search) => {
    let next = issues;
    for (const issue of moved) {
      if (!next.some((current) => current.id === issue.id)) continue;
      next = reconcile(search, next, issue);
    }
    return sortForSearch(search, next);
  });
  recordIssueRevisions(
    client,
    moved.map((issue) => issue.id),
  );
  await settleFilteredLists(client, moved, before);
}

function addToLists(client: QueryClient, next: Issue): void {
  const before = filteredListsHolding(client, [next]);
  eachIssueList(client, { queryKey: [ISSUES_ROOT] }, (issues, search) =>
    reconcile(search, issues, next),
  );
  recordIssueRevisions(client, [next.id]);
  settleFilteredLists(client, [next], before).catch(() => undefined);
}

function refreshCounts(client: QueryClient): void {
  client.invalidateQueries({ queryKey: [ISSUE_SUMMARY_ROOT] }).catch(() => undefined);
  staleBoardPages(client);
}

interface IssueListMutations {
  pending: number;
  readonly canceledFetches: Map<string, QueryKey>;
}

const issueListMutations = new WeakMap<QueryClient, IssueListMutations>();

async function beginIssueListMutation(client: QueryClient): Promise<void> {
  const mutations = issueListMutations.get(client) ?? { pending: 0, canceledFetches: new Map() };
  mutations.pending += 1;
  issueListMutations.set(client, mutations);
  await cancelIssueListFetches(client);
}

async function cancelIssueListFetches(client: QueryClient): Promise<void> {
  const fetching = client
    .getQueryCache()
    .findAll({ queryKey: [ISSUES_ROOT] })
    .filter((query) => query.state.fetchStatus !== 'idle');
  const mutations = issueListMutations.get(client);
  for (const query of fetching) {
    mutations?.canceledFetches.set(query.queryHash, query.queryKey);
  }
  await cancelIssueQueries(client, { queryKey: [ISSUES_ROOT] });
}

async function cancelIssueQueries(
  client: QueryClient,
  filters: { readonly queryKey: QueryKey; readonly exact?: boolean },
): Promise<void> {
  const fetching = client
    .getQueryCache()
    .findAll(filters)
    .filter((query) => query.state.fetchStatus !== 'idle');
  const invalidated = fetching.filter((query) => query.state.isInvalidated);
  for (const query of fetching) {
    if (query.state.data === undefined || query.state.status !== 'success') continue;
    const { data, dataUpdatedAt, isInvalidated } = query.state;
    client.setQueryData(query.queryKey, data, { updatedAt: dataUpdatedAt });
    if (isInvalidated) query.invalidate();
  }
  const cancellation = client.cancelQueries(filters);
  for (const query of invalidated) query.invalidate();
  await Promise.allSettled([cancellation]);
}

async function finishIssueListMutation(client: QueryClient): Promise<void> {
  await cancelIssueListFetches(client);
  const mutations = issueListMutations.get(client);
  if (mutations === undefined) return;
  mutations.pending -= 1;
  if (mutations.pending > 0) return;
  issueListMutations.delete(client);
  for (const key of mutations.canceledFetches.values()) {
    client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined);
  }
}

async function invalidateIssueCaches(client: QueryClient): Promise<void> {
  await Promise.allSettled([
    client.invalidateQueries({ queryKey: [ISSUES_ROOT] }),
    client.invalidateQueries({ queryKey: [ISSUE_ROOT] }),
  ]);
}

function resortTeamIssueLists(client: QueryClient, teamId: string): void {
  eachIssueList(client, { queryKey: queryKeys.issueTeam(teamId) }, (issues, search) =>
    sortForSearch(search, issues),
  );
}

const SUPPORTED_PROPERTY_KEYS = [
  'stateId',
  'priority',
  'assigneeId',
  'estimate',
  'projectId',
  'milestoneId',
  'cycleId',
  'dueDate',
  'labelIds',
  'reviewerIds',
  'parentId',
] as const;

export function hasSupportedProperty(patch: IssuePatch): boolean {
  return SUPPORTED_PROPERTY_KEYS.some((key) => patch[key] !== undefined);
}

export function filterSupportedPatch(patch: IssuePatch): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const key of SUPPORTED_PROPERTY_KEYS) {
    if (patch[key] !== undefined) {
      filtered[key] = patch[key];
    }
  }
  return filtered;
}

interface ActiveIssueMutation {
  readonly sequence: number;
  readonly patch: IssuePatch;
  readonly assignment: Partial<OptimisticAssignment>;
  entry: PropertyUndoEntry | undefined;
  status: 'pending' | 'succeeded' | 'failed';
}

interface IssueMutationTracker {
  readonly rootBase: Issue;
  readonly active: ActiveIssueMutation[];
}

const mutationTrackers = new Map<string, IssueMutationTracker>();

function cachedMutationBase(
  detail: Issue | undefined,
  cached: Issue | undefined,
  fallback: Issue,
): Issue {
  if (detail === undefined) return cached ?? fallback;
  if (cached === undefined || detail.syncId > cached.syncId) return detail;
  if (cached.syncId > detail.syncId) return cached;
  const next = { ...detail };
  const actorFields = {
    creator: ['creatorUserId', 'creatorAgentId'],
    assignee: ['assigneeUserId', 'assigneeAgentId'],
    owner: ['ownerUserId'],
  } as const;
  for (const role of ['creator', 'assignee', 'owner'] as const) {
    if (next[role] !== undefined || cached[role] === undefined) continue;
    next[role] = cached[role];
    for (const key of actorFields[role]) {
      if (next[key] === undefined && cached[key] !== undefined)
        Object.assign(next, { [key]: cached[key] });
    }
  }
  return next;
}

function restoredIssueDetail(
  detail: IssueDetail | undefined,
  issue: Issue,
): IssueDetail | undefined {
  if (detail === undefined) return undefined;
  return { ...detail, issue: { ...issue, description: detail.issue.description } };
}

type OptimisticAssignment = Pick<
  Issue,
  'assigneeId' | 'assigneeUserId' | 'assigneeAgentId' | 'assignee'
>;

function optimisticAssignment(
  client: QueryClient,
  issue: Issue,
  assigneeId: string | null | undefined,
  assigneeAgentId?: string | null,
): Partial<OptimisticAssignment> {
  if (assigneeAgentId !== undefined && assigneeAgentId !== null) {
    const current = resolveIssueActor(issue, 'assignee');
    return {
      assigneeId: null,
      assigneeUserId: null,
      assigneeAgentId,
      assignee:
        current?.type === 'agent' && current.id === assigneeAgentId
          ? current
          : {
              type: 'agent',
              id: assigneeAgentId,
              name: 'Unknown agent',
              avatar: null,
              deleted: false,
            },
    };
  }
  if (assigneeId === undefined) {
    return assigneeAgentId === null
      ? { assigneeId: null, assigneeUserId: null, assigneeAgentId: null, assignee: null }
      : {};
  }
  let actor: IssueActor | null = null;
  if (assigneeId !== null) {
    const member = client
      .getQueriesData<Bootstrap>({ queryKey: [BOOTSTRAP_ROOT] })
      .flatMap(([, bootstrap]) =>
        bootstrap?.organizationId === issue.organizationId ? bootstrap.members : [],
      )
      .find((member) => member.id === assigneeId);
    actor = humanIssueActor(assigneeId, member);
    if (
      member === undefined &&
      issue.assignee?.type === 'user' &&
      issue.assignee.id === assigneeId
    ) {
      actor = issue.assignee;
    }
  }
  return { assigneeId, assigneeUserId: assigneeId, assigneeAgentId: null, assignee: actor };
}

function applyPatchToIssue(
  base: Issue,
  patch: IssuePatch,
  assignment: Partial<OptimisticAssignment>,
): Issue {
  const next: Issue = Object.assign({}, base);
  if (patch.stateId !== undefined) next.stateId = patch.stateId;
  if (patch.priority !== undefined) next.priority = patch.priority;
  Object.assign(next, assignment);
  if (patch.estimate !== undefined) next.estimate = patch.estimate;
  if (patch.projectId !== undefined) next.projectId = patch.projectId;
  if (patch.milestoneId !== undefined) next.milestoneId = patch.milestoneId;
  if (patch.cycleId !== undefined) next.cycleId = patch.cycleId;
  if (patch.dueDate !== undefined) next.dueDate = patch.dueDate;
  if (patch.labelIds !== undefined) next.labelIds = [...patch.labelIds];
  if (patch.reviewerIds !== undefined) next.reviewerIds = [...patch.reviewerIds];
  if (patch.parentId !== undefined) next.parentId = patch.parentId;
  return next;
}

function reconcileTracker(tracker: IssueMutationTracker): void {
  let currentBase = tracker.rootBase;

  for (const mutation of [...tracker.active].sort((a, b) => a.sequence - b.sequence)) {
    if (mutation.status === 'failed') {
      continue;
    }

    const nextEntry = captureIssueHistory(currentBase, mutation.patch, mutation.sequence);

    if (mutation.status === 'succeeded' && nextEntry !== undefined) {
      const existing = getTabUndoStack().find((entry) => entry.sequence === mutation.sequence);

      if (existing !== undefined) {
        Object.assign(existing.inversePatch, nextEntry.inversePatch);
        Object.assign(existing.expectedForUndo, nextEntry.expectedForUndo);
        Object.assign(existing.expectedForRedo, nextEntry.expectedForRedo);
      }
    }

    mutation.entry = nextEntry;
    currentBase = applyPatchToIssue(currentBase, mutation.patch, mutation.assignment);
  }
}

function markTrackedMutationFailed(issueId: string, sequence: number): void {
  const tracker = mutationTrackers.get(issueId);
  if (tracker === undefined) return;
  const mutation = tracker.active.find((item) => item.sequence === sequence);
  if (mutation !== undefined) mutation.status = 'failed';
  reconcileTracker(tracker);
  if (!hasPendingMutation(tracker)) mutationTrackers.delete(issueId);
}

function hasPendingMutation(tracker: IssueMutationTracker): boolean {
  return tracker.active.some((mutation) => mutation.status === 'pending');
}

function assignScalarDelta(
  field: string,
  patchValue: unknown,
  issueValue: unknown,
  inversePatch: Record<string, unknown>,
  expectedForUndo: Record<string, unknown>,
  expectedForRedo: Record<string, unknown>,
): void {
  if (patchValue === undefined) return;
  inversePatch[field] = issueValue;
  expectedForUndo[field] = patchValue;
  expectedForRedo[field] = issueValue;
}

function buildUndoDeltas(issue: Issue, patch: IssuePatch) {
  const inversePatch: Record<string, unknown> = {};
  const expectedForUndo: Record<string, unknown> = {
    labelIds: [...issue.labelIds],
    reviewerIds: [...(issue.reviewerIds ?? [])],
    parentId: issue.parentId,
  };
  const expectedForRedo: Record<string, unknown> = {
    labelIds: [...issue.labelIds],
    reviewerIds: [...(issue.reviewerIds ?? [])],
    parentId: issue.parentId,
  };

  assignScalarDelta(
    'stateId',
    patch.stateId,
    issue.stateId,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  assignScalarDelta(
    'priority',
    patch.priority,
    issue.priority,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  assignScalarDelta(
    'assigneeId',
    patch.assigneeId,
    issue.assigneeId,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  if (patch.assigneeId !== undefined) {
    expectedForUndo['assigneeAgentId'] = null;
    expectedForRedo['assigneeAgentId'] = issue.assigneeAgentId ?? null;
  }
  assignScalarDelta(
    'estimate',
    patch.estimate,
    issue.estimate,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  assignScalarDelta(
    'cycleId',
    patch.cycleId,
    issue.cycleId,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  assignScalarDelta(
    'dueDate',
    patch.dueDate,
    issue.dueDate,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );
  assignScalarDelta(
    'milestoneId',
    patch.milestoneId,
    issue.milestoneId,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  );

  if (patch.projectId !== undefined) {
    inversePatch['projectId'] = issue.projectId;
    expectedForUndo['projectId'] = patch.projectId;
    expectedForRedo['projectId'] = issue.projectId;

    if (issue.milestoneId !== null) {
      inversePatch['milestoneId'] = issue.milestoneId;
      expectedForUndo['milestoneId'] = null;
      expectedForRedo['milestoneId'] = issue.milestoneId;
    }
  }

  if (patch.labelIds !== undefined) {
    inversePatch['labelIds'] = [...issue.labelIds];
    expectedForUndo['labelIds'] = [...patch.labelIds];
    expectedForRedo['labelIds'] = [...issue.labelIds];
  }

  if (patch.reviewerIds !== undefined) {
    inversePatch['reviewerIds'] = [...(issue.reviewerIds ?? [])];
    expectedForUndo['reviewerIds'] = [...patch.reviewerIds];
    expectedForRedo['reviewerIds'] = [...(issue.reviewerIds ?? [])];
  }

  if (patch.parentId !== undefined) {
    inversePatch['parentId'] = issue.parentId;
    expectedForUndo['parentId'] = patch.parentId;
    expectedForRedo['parentId'] = issue.parentId;
  }

  return { inversePatch, expectedForUndo, expectedForRedo };
}

function resolvePropertyLabel(patch: IssuePatch): string {
  if (patch.stateId !== undefined) return 'Status';
  if (patch.priority !== undefined) return 'Priority';
  if (patch.assigneeId !== undefined) return 'Assignee';
  if (patch.estimate !== undefined) return 'Estimate';
  if (patch.projectId !== undefined) return 'Project';
  if (patch.milestoneId !== undefined) return 'Milestone';
  if (patch.cycleId !== undefined) return 'Sprint';
  if (patch.dueDate !== undefined) return 'Due date';
  if (patch.labelIds !== undefined) return 'Labels';
  if (patch.reviewerIds !== undefined) return 'Reviewers';
  if (patch.parentId !== undefined) return 'Parent';
  return 'Property';
}

export function captureIssueHistory(
  issue: Issue,
  patch: IssuePatch,
  sequence: number,
): PropertyUndoEntry | undefined {
  const { assigneeId: _assigneeId, ...withoutAssignee } = patch;
  const historyPatch =
    resolveIssueActor(issue, 'assignee')?.type === 'agent' ? withoutAssignee : patch;
  const supportedForwardPatch = filterSupportedPatch(historyPatch);

  if (patch.expected !== undefined || Object.keys(supportedForwardPatch).length === 0) {
    return undefined;
  }

  const { inversePatch, expectedForUndo, expectedForRedo } = buildUndoDeltas(issue, historyPatch);

  return {
    sequence,
    issue,
    propertyLabel: resolvePropertyLabel(historyPatch),
    patch: supportedForwardPatch,
    inversePatch,
    expectedForUndo,
    expectedForRedo,
  };
}

function matchesOptimisticDetail(
  client: QueryClient,
  current: IssueDetail | undefined,
  optimistic: IssueDetail | undefined,
): boolean {
  if (current === undefined || optimistic === undefined) return false;
  if (current === optimistic) return true;
  const profiled = replayIssueActorProfiles(client, optimistic.issue);
  return (
    profiled !== optimistic.issue &&
    current.issue.description === optimistic.issue.description &&
    issueFingerprint(current.issue) === issueFingerprint(profiled)
  );
}

export function useUpdateIssue() {
  const client = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (input: { issue: Issue; patch: IssuePatch }): Promise<Issue> => {
      const result = await apiFetch(`/api/issues/${input.issue.id}`, issueEnvelopeSchema, {
        method: 'PATCH',
        body: input.patch,
      });
      return result.issue;
    },
    onMutate: async (input) => {
      let tracker = mutationTrackers.get(input.issue.id);
      if (tracker === undefined) {
        const detailKey = queryKeys.issue(input.issue.identifier);
        const heldDetail = client.getQueryData<IssueDetail>(detailKey);
        const cached = authoritativeCachedIssue(client, input.issue.id);
        const fallbackBase = cachedMutationBase(
          heldDetail?.issue,
          cached.kind === 'found' ? cached.issue : undefined,
          input.issue,
        );
        tracker = { rootBase: fallbackBase, active: [] };
        mutationTrackers.set(input.issue.id, tracker);
      }

      let currentBase = replayIssueActorProfiles(client, tracker.rootBase);
      for (const m of tracker.active) {
        if (m.status === 'failed') {
          continue;
        }
        currentBase = replayIssueActorProfiles(
          client,
          applyPatchToIssue(currentBase, m.patch, m.assignment),
        );
      }

      const sequence = nextActionSequence();
      const undoEntry = captureIssueHistory(currentBase, input.patch, sequence);
      const assignment = optimisticAssignment(client, currentBase, input.patch.assigneeId);

      const activeRecord: ActiveIssueMutation = {
        sequence,
        patch: input.patch,
        assignment,
        entry: undoEntry,
        status: 'pending',
      };
      tracker.active.push(activeRecord);

      const detailKey = queryKeys.issue(input.issue.identifier);
      await Promise.allSettled([
        beginIssueListMutation(client),
        cancelIssueQueries(client, { queryKey: detailKey, exact: true }),
      ]);
      const previousDetail = client.getQueryData<IssueDetail>(detailKey);

      const { reviewerIds, ...patch } = input.patch;
      const optimistic: Issue = {
        ...currentBase,
        ...patch,
        ...assignment,
        ...(reviewerIds === undefined ? {} : { reviewerIds: [...reviewerIds] }),
        labelIds:
          input.patch.labelIds === undefined ? currentBase.labelIds : [...input.patch.labelIds],
      };
      placeIssue(client, optimistic, false);
      let optimisticDetail: IssueDetail | undefined;
      if (previousDetail !== undefined) {
        optimisticDetail = client.setQueryData<IssueDetail>(detailKey, {
          ...previousDetail,
          issue: {
            ...optimistic,
            description: input.patch.description ?? previousDetail.issue.description,
          },
        });
      }
      return {
        sequence,
        undoEntry,
        previousDetail: restoredIssueDetail(previousDetail, currentBase),
        optimisticDetail,
        previousIssue: currentBase,
        identifier: input.issue.identifier,
        detailResetMarks: issueQueryResetMarks(client, [detailKey]),
        issueRevision: issueRevisionGeneration(client, input.issue.id),
      };
    },
    onError: (error, input, context) => {
      if (context !== undefined) {
        markTrackedMutationFailed(input.issue.id, context.sequence);
      }

      const currentDetail =
        context === undefined
          ? undefined
          : client.getQueryData<IssueDetail>(queryKeys.issue(context.identifier));
      const detailWasReset =
        context?.previousDetail !== undefined &&
        issueQueryWasReset(client, context.detailResetMarks, queryKeys.issue(context.identifier));
      const serverMovedOn =
        currentDetail !== undefined &&
        currentDetail !== context?.optimisticDetail &&
        currentDetail.issue.syncId > input.issue.syncId;
      const canRestoreList =
        context !== undefined &&
        !serverMovedOn &&
        issueRevisionGeneration(client, input.issue.id) === context.issueRevision;
      const canRestoreDetail =
        canRestoreList &&
        !detailWasReset &&
        matchesOptimisticDetail(client, currentDetail, context.optimisticDetail);
      if (canRestoreList)
        placeIssue(client, replayIssueActorProfiles(client, context.previousIssue));
      if (canRestoreDetail && context?.previousDetail !== undefined) {
        client.setQueryData(queryKeys.issue(context.identifier), {
          ...currentDetail,
          issue: replayIssueActorProfiles(client, context.previousDetail.issue),
          descriptionHtml: context.previousDetail.descriptionHtml,
        });
      }
      if (!canRestoreList || (context?.previousDetail !== undefined && !canRestoreDetail)) {
        invalidateIssueCaches(client).catch(() => undefined);
      }
      toast({ title: 'Could not save', description: messageOf(error), tone: 'danger' });
    },
    onSuccess: async (issue, input, context) => {
      const tracker = mutationTrackers.get(input.issue.id);
      const activeRecord = tracker?.active.find(
        (mutation) => mutation.sequence === context?.sequence,
      );

      if (activeRecord !== undefined) {
        activeRecord.status = 'succeeded';
      }
      const entryToCommit = activeRecord?.entry ?? context?.undoEntry;

      if (entryToCommit !== undefined) {
        recordTabPropertyChange(entryToCommit);
      }

      placeIssue(client, issue);
      await settleIssueOccurrences(client, issue);
      refreshCounts(client);
      client.setQueryData<IssueDetail>(queryKeys.issue(issue.identifier), (current) =>
        current === undefined || current.issue.syncId > issue.syncId
          ? current
          : { ...current, issue },
      );
    },
    onSettled: async (_issue, _error, input, context) => {
      const tracker = mutationTrackers.get(input.issue.id);

      if (tracker !== undefined && context !== undefined) {
        const mutation = tracker.active.find((item) => item.sequence === context.sequence);

        if (mutation !== undefined && _error === undefined) {
          mutation.status = 'succeeded';
        }

        if (!hasPendingMutation(tracker)) {
          mutationTrackers.delete(input.issue.id);
        }
      }

      await finishIssueListMutation(client);
      if (input.patch.parentId === undefined) return;

      client.invalidateQueries({ queryKey: [ISSUE_ROOT] }).catch(() => undefined);
    },
  });
}

export interface IssueRegrouping {
  readonly stateId?: string;
  readonly cycleId?: string | null;
  readonly projectId?: string | null;
  readonly milestoneId?: string | null;
  readonly assigneeId?: string | null;
  readonly assigneeAgentId?: string | null;
  readonly priority?: number;
}

export type MoveInput = IssueRegrouping & {
  readonly issue: Issue;
  readonly beforeId: string | null;
  readonly afterId: string | null;
  readonly beforeOrder: number | null;
  readonly afterOrder: number | null;
  readonly expected?: IssueMoveExpected;
};

const moveDeletionGenerations = new WeakMap<MoveInput, number>();

interface MoveListSnapshot {
  readonly key: QueryKey;
  readonly before: Issue | undefined;
  readonly optimistic: Issue | undefined;
  readonly listRevision: number;
}

interface MoveMutationContext {
  readonly lists: readonly MoveListSnapshot[];
  readonly deletionGeneration: number;
  readonly issueRevision: number;
  readonly resetMarks: ReadonlyMap<string, number>;
}

export interface IssueMoveSettlement {
  readonly issues: readonly Issue[];
  readonly issueWasDeletedDuringSettlement: boolean;
}

function regroupingOf(input: MoveInput): IssueRegrouping {
  return {
    ...(input.stateId === undefined ? {} : { stateId: input.stateId }),
    ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.milestoneId === undefined ? {} : { milestoneId: input.milestoneId }),
    ...(input.assigneeId === undefined ? {} : { assigneeId: input.assigneeId }),
    ...(input.assigneeAgentId === undefined ? {} : { assigneeAgentId: input.assigneeAgentId }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
  };
}

function restoreFailedMoveAfterUnavailableRefresh(
  client: QueryClient,
  input: MoveInput,
  context: MoveMutationContext,
  refreshKeys: readonly QueryKey[],
): void {
  if (issueDeletionGeneration(client, input.issue.id) !== context.deletionGeneration) return;
  if (issueRevisionGeneration(client, input.issue.id) !== context.issueRevision) return;
  if (authoritativeCachedIssue(client, input.issue.id).kind !== 'missing') return;
  for (const snapshot of context.lists) {
    if (snapshot.before === undefined || snapshot.optimistic !== undefined) continue;
    if (!refreshKeys.includes(snapshot.key)) continue;
    if (issueMutationListRevisionGeneration(client, snapshot.key) !== snapshot.listRevision)
      continue;
    const query = client.getQueryCache().find({ queryKey: snapshot.key, exact: true });
    if (query === undefined || query.state.error === null) continue;
    const before = replayIssueActorProfiles(client, snapshot.before);
    client.setQueryData<IssuePages>(snapshot.key, (pages) =>
      pages === undefined
        ? pages
        : restoreIssueInPages(pages, searchOf(snapshot.key), input.issue.id, before),
    );
  }
}

function failedMoveRollbackFenced(
  client: QueryClient,
  input: MoveInput,
  context: MoveMutationContext | undefined,
): boolean {
  return (
    context !== undefined &&
    issueRevisionGeneration(client, input.issue.id) !== context.issueRevision
  );
}

async function rollbackFailedMove(
  client: QueryClient,
  input: MoveInput,
  context: MoveMutationContext | undefined,
): Promise<void> {
  const lists = context?.lists ?? [];
  const refreshKeys: QueryKey[] = [];
  const expected = new Set(
    lists.flatMap((snapshot) =>
      snapshot.optimistic === undefined
        ? []
        : [issueFingerprint(replayIssueActorProfiles(client, snapshot.optimistic))],
    ),
  );
  const resetMarks = context?.resetMarks ?? new Map<string, number>();
  const current = client
    .getQueriesData<IssuePages>({ queryKey: [ISSUES_ROOT] })
    .flatMap(([key, pages]) => {
      if (issueQueryWasReset(client, resetMarks, key)) return [];
      const found = issueFromPages(pages, input.issue.id);
      return found === undefined ? [] : [found];
    });
  const hasOptimistic = current.some((issue) => expected.has(issueFingerprint(issue)));
  const intervening = current.some((issue) => !expected.has(issueFingerprint(issue)));

  for (const snapshot of lists) {
    if (issueQueryWasReset(client, resetMarks, snapshot.key)) {
      refreshKeys.push(snapshot.key);
      continue;
    }
    const pages = client.getQueryData<IssuePages>(snapshot.key);
    const found = issueFromPages(pages, input.issue.id);
    const stillOptimistic =
      found === undefined
        ? snapshot.optimistic === undefined
        : snapshot.optimistic !== undefined &&
          issueFingerprint(found) ===
            issueFingerprint(replayIssueActorProfiles(client, snapshot.optimistic));
    if (hasOptimistic && !intervening && stillOptimistic) {
      client.setQueryData<IssuePages>(snapshot.key, (pages) => {
        if (pages === undefined) return pages;
        const found = issueFromPages(pages, input.issue.id);
        if (found !== undefined && !expected.has(issueFingerprint(found))) return pages;
        return restoreIssueInPages(
          pages,
          searchOf(snapshot.key),
          input.issue.id,
          snapshot.before === undefined
            ? undefined
            : replayIssueActorProfiles(client, snapshot.before),
        );
      });
      continue;
    }
    if (intervening && !stillOptimistic) continue;
    refreshKeys.push(snapshot.key);
  }
  await refreshIssueListsUntilStable(client, refreshKeys, [input.issue.id], true, false);
  if (context !== undefined) {
    restoreFailedMoveAfterUnavailableRefresh(client, input, context, refreshKeys);
  }
}

export function useMoveIssue() {
  const client = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (input: MoveInput): Promise<IssueMoveSettlement> => {
      const deletionGeneration =
        moveDeletionGenerations.get(input) ?? issueDeletionGeneration(client, input.issue.id);
      const result = await apiFetch(`/api/issues/${input.issue.id}/move`, issueMoveResultSchema, {
        method: 'POST',
        body: {
          ...regroupingOf(input),
          beforeId: input.beforeId,
          afterId: input.afterId,
          ...(input.expected === undefined ? {} : { expected: input.expected }),
        },
      });
      return {
        issues: [result.issue, ...result.rebalanced],
        get issueWasDeletedDuringSettlement() {
          return issueDeletionGeneration(client, input.issue.id) !== deletionGeneration;
        },
      };
    },
    onMutate: async (input) => {
      moveDeletionGenerations.set(input, issueDeletionGeneration(client, input.issue.id));
      await beginIssueListMutation(client);
      const before = client.getQueriesData<IssuePages>({ queryKey: [ISSUES_ROOT] });
      const optimistic: Issue = {
        ...input.issue,
        ...regroupingOf(input),
        ...optimisticAssignment(client, input.issue, input.assigneeId, input.assigneeAgentId),
        sortOrder: sortOrderBetween(input.beforeOrder, input.afterOrder),
      };
      placeMovedIssue(client, optimistic);
      return {
        lists: before.map(([key, pages]) => ({
          key,
          before: issueFromPages(pages, input.issue.id),
          optimistic: issueFromPages(client.getQueryData<IssuePages>(key), input.issue.id),
          listRevision: issueMutationListRevisionGeneration(client, key),
        })),
        deletionGeneration:
          moveDeletionGenerations.get(input) ?? issueDeletionGeneration(client, input.issue.id),
        issueRevision: issueRevisionGeneration(client, input.issue.id),
        resetMarks: issueQueryResetMarks(
          client,
          before.map(([key]) => key),
        ),
      };
    },
    onError: async (error, input, context) => {
      toast({ title: 'Could not move that issue', description: messageOf(error), tone: 'danger' });
      if (failedMoveRollbackFenced(client, input, context)) await invalidateIssueCaches(client);
      else await rollbackFailedMove(client, input, context);
    },
    onSuccess: async (settlement, input) => {
      const confirmedDeletedIds = settlement.issues
        .filter((issue) => issueDeletionGeneration(client, issue.id) > 0)
        .map((issue) => issue.id);
      const confirmedDeleted = new Set(confirmedDeletedIds);
      await placeIssues(
        client,
        settlement.issues.filter((issue) => !confirmedDeleted.has(issue.id)),
      );
      for (const issue of settlement.issues) {
        if (!confirmedDeleted.has(issue.id)) await settleIssueOccurrences(client, issue);
      }
      if (confirmedDeleted.size > 0) dropFromIssueLists(client, confirmedDeleted);
      if (settlement.issueWasDeletedDuringSettlement) {
        dropFromIssueLists(client, new Set([input.issue.id]));
      }
    },
    onSettled: async (_moved, _error, input) => {
      await finishIssueListMutation(client);
      resortTeamIssueLists(client, input.issue.teamId);
      refreshCounts(client);
    },
  });
}

export interface CreateIssueInput {
  readonly teamId: string;
  readonly title: string;
  readonly description: string;
  readonly stateId?: string;
  readonly priority: number;
  readonly assigneeId: string | null;
  readonly reviewerIds?: readonly string[];
  readonly projectId: string | null;
  readonly cycleId: string | null;
  readonly parentId?: string | null;
  readonly dueDate?: string | null;
  readonly estimate: number | null;
  readonly labelIds: readonly string[];
}

export function useCreateIssue(_teamId: string) {
  const client = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (input: CreateIssueInput): Promise<Issue> => {
      const result = await apiFetch('/api/issues', issueEnvelopeSchema, {
        method: 'POST',
        body: input,
      });
      return result.issue;
    },
    onError: (error) => {
      toast({
        title: 'Could not create that issue',
        description: messageOf(error),
        tone: 'danger',
      });
    },
    onSuccess: (issue, input) => {
      addToLists(client, issue);
      refreshCounts(client);
      if (input.parentId === undefined || input.parentId === null) return;
      client.invalidateQueries({ queryKey: [ISSUE_ROOT] }).catch(() => undefined);
    },
  });
}

interface DeleteListSnapshot {
  readonly key: QueryKey;
  readonly before: IssuePages | undefined;
  readonly optimistic: IssuePages | undefined;
}

interface DeleteMutationContext {
  readonly lists: readonly DeleteListSnapshot[];
  readonly issueRevisions: ReadonlyMap<string, number>;
  readonly resetMarks: ReadonlyMap<string, number>;
}

function dropFromIssueLists(client: QueryClient, removed: ReadonlySet<string>): void {
  eachIssueList(client, { queryKey: [ISSUES_ROOT] }, (issues) => withoutIssues(issues, removed));
}

function orphanRemovedParent(detail: IssueDetail, removed: ReadonlySet<string>): IssueDetail {
  const parentIdRemoved = detail.issue.parentId !== null && removed.has(detail.issue.parentId);
  const parentRemoved = detail.parent !== null && removed.has(detail.parent.id);
  if (!(parentIdRemoved || parentRemoved)) return detail;
  return {
    ...detail,
    issue: parentIdRemoved ? { ...detail.issue, parentId: null } : detail.issue,
    parent: null,
  };
}

async function dropFromIssueDetails(
  client: QueryClient,
  removed: ReadonlySet<string>,
): Promise<void> {
  const fetchingKeys = client
    .getQueryCache()
    .findAll({ queryKey: [ISSUE_ROOT] })
    .flatMap((query) => (query.state.fetchStatus === 'idle' ? [] : [query.queryKey]));
  await Promise.allSettled(
    fetchingKeys.map((key) => cancelIssueQueries(client, { queryKey: key, exact: true })),
  );
  for (const [key, detail] of client.getQueriesData<IssueDetail>({ queryKey: [ISSUE_ROOT] })) {
    if (detail === undefined) continue;
    if (removed.has(detail.issue.id)) {
      client.resetQueries({ queryKey: key, exact: true }).catch(() => undefined);
      continue;
    }
    let next = orphanRemovedParent(detail, removed);
    for (const id of removed) next = withoutSubIssue(next, id) ?? next;
    if (next !== detail) client.setQueryData(key, next);
  }
  for (const key of fetchingKeys) {
    client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined);
  }
}

function deletionChangedIssueIds(snapshot: DeleteListSnapshot): string[] {
  if (snapshot.before === undefined) return [];
  return flattenIssuePages(snapshot.before).flatMap((issue) => {
    const optimistic = issueFromPages(snapshot.optimistic, issue.id);
    return optimistic === undefined || issueFingerprint(optimistic) !== issueFingerprint(issue)
      ? [issue.id]
      : [];
  });
}

function restoreDeletedIssueInPages(
  pages: IssuePages,
  snapshot: IssuePages | undefined,
  issueId: string,
  before: Issue | undefined,
): IssuePages {
  return mapIssuePages(pages, (issues) => {
    const currentIndex = issues.findIndex((issue) => issue.id === issueId);
    if (before === undefined) {
      return currentIndex === -1 ? issues : issues.filter((issue) => issue.id !== issueId);
    }
    if (currentIndex !== -1) {
      const restored = [...issues];
      restored[currentIndex] = before;
      return restored;
    }
    const beforeRows = snapshot === undefined ? [] : flattenIssuePages(snapshot);
    const snapshotIndex = beforeRows.findIndex((issue) => issue.id === issueId);
    const previous = beforeRows
      .slice(0, Math.max(0, snapshotIndex))
      .reverse()
      .find((issue) => issues.some((current) => current.id === issue.id));
    if (previous !== undefined) {
      const insertAt = issues.findIndex((issue) => issue.id === previous.id) + 1;
      return [...issues.slice(0, insertAt), before, ...issues.slice(insertAt)];
    }
    const following = beforeRows
      .slice(snapshotIndex + 1)
      .find((issue) => issues.some((current) => current.id === issue.id));
    if (following !== undefined) {
      const insertAt = issues.findIndex((issue) => issue.id === following.id);
      return [...issues.slice(0, insertAt), before, ...issues.slice(insertAt)];
    }
    return [...issues, before];
  });
}

function restorableDeletedIssueIds(
  client: QueryClient,
  context: DeleteMutationContext,
  changedIds: readonly string[],
): string[] {
  return changedIds.filter(
    (issueId) => issueRevisionGeneration(client, issueId) === context.issueRevisions.get(issueId),
  );
}

function cachedIssueMatches(present: Issue | undefined, expected: Issue | undefined): boolean {
  if (present === undefined) return expected === undefined;
  return expected !== undefined && issueFingerprint(present) === issueFingerprint(expected);
}

function restoreIssueList(
  client: QueryClient,
  context: DeleteMutationContext,
  snapshot: DeleteListSnapshot,
  current: IssuePages | undefined,
): IssuePages | undefined {
  const changedIds = deletionChangedIssueIds(snapshot);
  if (changedIds.length === 0) return current;
  const restorable = restorableDeletedIssueIds(client, context, changedIds);
  if (current === undefined) {
    return restorable.length === changedIds.length ? snapshot.before : current;
  }
  let restored = current;
  for (const issueId of restorable) {
    const optimistic = issueFromPages(snapshot.optimistic, issueId);
    if (!cachedIssueMatches(issueFromPages(restored, issueId), optimistic)) continue;
    restored = restoreDeletedIssueInPages(
      restored,
      snapshot.before,
      issueId,
      issueFromPages(snapshot.before, issueId),
    );
  }
  return mapIssuePages(restored, (issues) => sortForSearch(searchOf(snapshot.key), issues));
}

function restoreIssueLists(client: QueryClient, context: DeleteMutationContext): void {
  for (const snapshot of context.lists) {
    if (issueQueryWasReset(client, context.resetMarks, snapshot.key)) continue;
    client.setQueryData<IssuePages>(snapshot.key, (current) =>
      restoreIssueList(client, context, snapshot, current),
    );
  }
}

export class PartialIssueDelete extends Error {
  readonly gone: readonly string[];

  constructor(gone: readonly string[], cause: unknown) {
    super(messageOf(cause, 'That delete did not go through.'));
    this.name = 'PartialIssueDelete';
    this.gone = gone;
    this.cause = cause;
  }
}

async function deleteEach(issues: readonly Issue[]): Promise<readonly Issue[]> {
  const gone: string[] = [];
  for (const issue of issues) {
    try {
      await apiFetch(`/api/issues/${issue.id}`, issueDeletedSchema, { method: 'DELETE' });
    } catch (error: unknown) {
      throw new PartialIssueDelete(gone, error);
    }
    gone.push(issue.id);
  }
  return issues;
}

export function useDeleteIssues() {
  const client = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: deleteEach,
    onMutate: async (issues) => {
      await beginIssueListMutation(client);
      const before = client.getQueriesData<IssuePages>({
        queryKey: [ISSUES_ROOT],
      });
      dropFromIssueLists(client, new Set(issues.map((issue) => issue.id)));
      const lists = before.map(([key, pages]) => ({
        key,
        before: pages,
        optimistic: client.getQueryData<IssuePages>(key),
      }));
      const changedIds = new Set(lists.flatMap(deletionChangedIssueIds));
      return {
        lists,
        issueRevisions: new Map(
          [...changedIds].map((issueId) => [issueId, issueRevisionGeneration(client, issueId)]),
        ),
        resetMarks: issueQueryResetMarks(
          client,
          lists.map((snapshot) => snapshot.key),
        ),
      };
    },
    onError: async (error, _issues, context) => {
      const partiallyDeleted = error instanceof PartialIssueDelete && error.gone.length > 0;
      if (partiallyDeleted) {
        recordIssueDeletions(client, error.gone);
        recordIssueListRevisions(client, issueListKeys(client));
        await cancelIssueListFetches(client);
      }
      const resetChanged =
        context?.lists.some((snapshot) =>
          issueQueryWasReset(client, context.resetMarks, snapshot.key),
        ) ?? false;
      if (context !== undefined) restoreIssueLists(client, context);
      if (resetChanged) await invalidateIssueCaches(client);
      if (partiallyDeleted) {
        dropFromIssueLists(client, new Set(error.gone));
        await dropFromIssueDetails(client, new Set(error.gone));
      }
      toast({ title: 'Could not delete', description: messageOf(error), tone: 'danger' });
    },
    onSuccess: async (issues) => {
      const removed = new Set(issues.map((issue) => issue.id));
      recordIssueDeletions(
        client,
        issues.map((issue) => issue.id),
      );
      recordIssueListRevisions(client, issueListKeys(client));
      await cancelIssueListFetches(client);
      dropFromIssueLists(client, removed);
      await dropFromIssueDetails(client, removed);
    },
    onSettled: async () => {
      await finishIssueListMutation(client);
      refreshCounts(client);
      client.invalidateQueries({ queryKey: [ISSUE_FACETS_ROOT] }).catch(() => undefined);
    },
  });
}
