import { and, asc, desc, eq, isNull, type SQL, schema, sql } from '@orbit/db';
import type { DeveloperWork } from '@orbit/services/email';
import type { Principal } from '@orbit/shared/policy';
import { issueUrl } from '@orbit/shared/utils';
import type { SQLWrapper } from 'drizzle-orm';
import type { Executor } from '../internal.ts';

const { issue, project, workflowState, issueActivity, comment } = schema;
const listLimit = 3;
const workFields = {
  identifier: issue.identifier,
  title: issue.title,
  project: project.name,
  estimate: issue.estimate,
};
const total = sql<number>`count(*) over ()`.mapWith(Number);
function missingEstimates(estimate: SQLWrapper) {
  return sql<number>`count(*) filter (where ${estimate} is null) over ()`.mapWith(Number);
}

export const estimateAtCompletion = sql<number | null>`(coalesce((
  select coalesce(${issueActivity.fromValue}, 'null'::jsonb)
  from ${issueActivity}
  where ${issueActivity.organizationId} = ${issue.organizationId}
    and ${issueActivity.issueId} = ${issue.id}
    and ${issueActivity.field} = 'estimate'
    and ${issueActivity.createdAt} > ${issue.completedAt}
    and coalesce(${issueActivity.fromValue} #>> '{}', '0') ~ '^([0-9]{1,2}|100)$'
  order by ${issueActivity.createdAt}, ${issueActivity.id}
  limit 1
), to_jsonb(${issue.estimate})) #>> '{}')::integer`;

const actionLabels: Record<string, string> = {
  comment: 'Commented',
  created: 'Created',
  description: 'Updated description',
  title: 'Renamed issue',
  estimate: 'Changed the estimate',
  priority: 'Changed priority',
  stateId: 'Updated status',
  assigneeId: 'Changed assignee',
  reviewerIds: 'Changed reviewers',
  projectId: 'Changed project',
  cycleId: 'Changed sprint',
  milestoneId: 'Changed milestone',
  parentId: 'Changed parent',
  dueDate: 'Changed due date',
  labelId: 'Changed labels',
  relation: 'Changed issue relation',
  unarchived: 'Restored issue',
};

export function localDateRange(start: string, end: string, timezone: string) {
  return (column: SQLWrapper) =>
    sql`${column} >= (${start}::date::timestamp at time zone ${timezone})
      and ${column} < (${end}::date::timestamp at time zone ${timezone})`;
}

function latestContributions(
  database: Executor,
  principal: Principal,
  inWeek: ReturnType<typeof localDateRange>,
) {
  const events = database
    .select({
      id: issueActivity.id,
      issueId: issueActivity.issueId,
      at: issueActivity.createdAt,
      field: issueActivity.field,
    })
    .from(issueActivity)
    .where(
      and(
        eq(issueActivity.organizationId, principal.organizationId),
        eq(issueActivity.actorType, 'user'),
        eq(issueActivity.actorId, principal.userId),
        sql`${issueActivity.field} not in ('subscribed','unsubscribed','sortOrder')`,
        inWeek(issueActivity.createdAt),
      ),
    )
    .unionAll(
      database
        .select({
          id: comment.id,
          issueId: comment.issueId,
          at: comment.createdAt,
          field: sql<string>`'comment'`,
        })
        .from(comment)
        .where(
          and(
            eq(comment.organizationId, principal.organizationId),
            eq(comment.authorId, principal.userId),
            isNull(comment.deletedAt),
            inWeek(comment.createdAt),
          ),
        ),
    )
    .as('contributions');
  return database
    .selectDistinctOn([events.issueId], {
      issueId: events.issueId,
      at: events.at,
      field: events.field,
    })
    .from(events)
    .orderBy(events.issueId, desc(events.at), desc(events.id), events.field)
    .as('latest_contribution');
}

export async function developerWork(
  database: Executor,
  principal: Principal,
  scope: {
    visible: SQL;
    assigned: SQL;
    open: SQL;
    accessibleProject: SQL | undefined;
    creditedThisWeek: SQL;
    inWeek: ReturnType<typeof localDateRange>;
  },
  timezone: string,
  link: (path: string) => string,
) {
  const latest = latestContributions(database, principal, scope.inWeek);
  const projectJoin = and(eq(issue.projectId, project.id), scope.accessibleProject);
  const [completed, workedOn, assigned] = await Promise.all([
    database
      .select({
        ...workFields,
        estimate: estimateAtCompletion,
        total,
        missingEstimates: missingEstimates(estimateAtCompletion),
        at: issue.completedAt,
      })
      .from(issue)
      .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
      .leftJoin(project, projectJoin)
      .where(and(scope.visible, scope.creditedThisWeek))
      .orderBy(desc(issue.completedAt), asc(issue.identifier))
      .limit(listLimit),
    database
      .select({ ...workFields, total, at: latest.at, field: latest.field })
      .from(issue)
      .innerJoin(latest, eq(issue.id, latest.issueId))
      .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
      .leftJoin(project, projectJoin)
      .where(and(scope.visible, sql`(${scope.creditedThisWeek}) is not true`))
      .orderBy(desc(latest.at), asc(issue.identifier))
      .limit(listLimit),
    database
      .select({
        ...workFields,
        total,
        missingEstimates: missingEstimates(issue.estimate),
        points: sql<number>`coalesce(sum(${issue.estimate}) over (), 0)`.mapWith(Number),
        state: workflowState.name,
      })
      .from(issue)
      .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
      .leftJoin(project, projectJoin)
      .where(and(scope.assigned, scope.open))
      .orderBy(
        desc(isNull(issue.estimate)),
        asc(issue.dueDate),
        sql`nullif(${issue.priority},0) asc nulls last`,
        asc(issue.identifier),
      )
      .limit(listLimit),
  ]);
  const date = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: timezone,
  });
  function work(
    { identifier, title, project, estimate }: Omit<DeveloperWork, 'detail' | 'url'>,
    detail: string,
  ): DeveloperWork {
    return { identifier, title, project, estimate, detail, url: link(issueUrl(identifier)) };
  }
  return {
    completed: {
      total: completed[0]?.total ?? 0,
      rows: completed.map((row) =>
        work(row, row.at ? `Completed ${date.format(row.at)}` : 'Completed'),
      ),
    },
    workedOn: {
      total: workedOn[0]?.total ?? 0,
      rows: workedOn.map((row) =>
        work(row, `${actionLabels[row.field] ?? 'Updated issue'} · ${date.format(row.at)}`),
      ),
    },
    unestimated: {
      total: assigned[0]?.missingEstimates ?? 0,
      rows: assigned.filter((row) => row.estimate === null).map((row) => work(row, row.state)),
    },
    unestimatedCompleted: completed[0]?.missingEstimates ?? 0,
    openCount: assigned[0]?.total ?? 0,
    openPoints: assigned[0]?.points ?? 0,
  };
}
