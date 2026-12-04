import { and, asc, count, eq, isNull, type SQL, schema, sql } from '@orbit/db';
import type { WeeklyList, WeeklyReport } from '@orbit/services/email';
import { displayStatus, emailIssue, emailIssueFields } from '@orbit/services/email/issue-summary';
import { assertCan, type Principal } from '@orbit/shared/policy';
import { issueUrl, workspaceEmailUrl } from '@orbit/shared/utils';
import { issueFilterSchema } from '@orbit/shared/validators';
import { completionAttributionPerson } from '../analytics/person-attribution.ts';
import { activeSprintBurn } from '../analytics/sprints.ts';
import type { Executor } from '../internal.ts';
import { addDays } from '../work/issue-predicates.ts';
import { buildIssueWhere } from '../work/issue-query.ts';
import { visibleProjectFilter } from '../work/project-service.ts';
import { developerWork, estimateAtCompletion, localDateRange } from './developer-week.ts';

const { issue, workflowState, project } = schema;
const assignmentLimit = 4;
const projectLimit = 5;

export interface ReportCalendar {
  monday: string;
  today: string;
  timezone: string;
}

export async function buildWeeklyReport(
  database: Executor,
  principal: Principal,
  workspace: string,
  calendar: ReportCalendar,
  appUrl: string,
  asOf: Date,
): Promise<WeeklyReport> {
  assertCan(principal, 'project:read');
  const { monday, today, timezone } = calendar;
  const start = addDays(monday, -7);
  const now = new Date(`${today}T12:00:00Z`);
  const scope = (assigneeId?: string) =>
    buildIssueWhere(principal, {
      visibility: 'team',
      now,
      filter: issueFilterSchema.parse({ assigneeId }),
    });
  const visible = scope();
  const assigned = scope(principal.userId);
  const open = sql`${workflowState.category} not in ('completed','canceled')`;
  const day = sql<string>`(${issue.completedAt} at time zone ${timezone})::date::text`;
  const inWeek = localDateRange(start, monday, timezone);
  const bothWeeks = localDateRange(addDays(start, -7), monday, timezone);
  const credited = sql`${completionAttributionPerson()} = ${principal.userId}`;
  const completedThisWeek = sql`${workflowState.category} = 'completed' and ${inWeek(issue.completedAt)}`;
  const creditedThisWeek = sql`${completedThisWeek} and ${credited}`;
  const daily = database
    .select({
      day,
      issues: count(),
      personalPoints:
        sql<number>`coalesce(sum(${estimateAtCompletion}) filter (where ${credited}),0)`.mapWith(
          Number,
        ),
      points: sql<number>`coalesce(sum(${estimateAtCompletion}),0)`.mapWith(Number),
    })
    .from(issue)
    .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
    .where(and(visible, eq(workflowState.category, 'completed'), bothWeeks(issue.completedAt)))
    .groupBy(sql`1`);
  const label = (date: string, options: Intl.DateTimeFormatOptions) =>
    new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
  const dateStyle = { month: 'short', day: 'numeric' } as const;
  const accessibleProject = and(
    eq(project.organizationId, principal.organizationId),
    isNull(project.archivedAt),
    visibleProjectFilter(principal),
  );
  const link = (path: string) => workspaceEmailUrl(appUrl, principal.organizationId, path);
  const total = sql<number>`count(*) over ()`.mapWith(Number);
  const nextMonday = addDays(monday, 7);
  async function assignments(bucket: SQL): Promise<WeeklyList> {
    const rows = await database
      .select({
        ...emailIssueFields,
        total,
      })
      .from(issue)
      .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
      .leftJoin(project, and(eq(project.id, issue.projectId), accessibleProject))
      .where(and(assigned, open, bucket))
      .orderBy(
        asc(issue.dueDate),
        sql`nullif(${issue.priority},0) asc nulls last`,
        asc(issue.identifier),
      )
      .limit(assignmentLimit);
    return {
      total: rows[0]?.total ?? 0,
      rows: rows.map((row) => emailIssue(row, link(issueUrl(row.identifier)), timezone)),
    };
  }
  const counts = database
    .select({
      projectId: issue.projectId,
      scope: count().as('scope'),
      weekDone: sql<number>`count(*) filter (where ${completedThisWeek})`
        .mapWith(Number)
        .as('week_done'),
      weekPoints: sql<number>`sum(${estimateAtCompletion}) filter (where ${completedThisWeek})`
        .mapWith(Number)
        .as('week_points'),
      unestimatedOpen: sql<number>`count(*) filter (where ${open} and ${issue.estimate} is null)`
        .mapWith(Number)
        .as('unestimated_open'),
      overdue: sql<number>`count(*) filter (where ${open} and ${issue.dueDate} < ${today})`
        .mapWith(Number)
        .as('overdue'),
      done: sql<number>`count(*) filter (where ${workflowState.category} = 'completed')`
        .mapWith(Number)
        .as('done'),
    })
    .from(issue)
    .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
    .where(and(visible, sql`${workflowState.category} <> 'canceled'`))
    .groupBy(issue.projectId)
    .as('project_counts');
  const projects = database
    .select({
      total,
      name: project.name,
      slug: project.slug,
      status: project.status,
      health: project.health,
      target: project.targetDate,
      overdue: sql<number>`coalesce(${counts.overdue},0)`.mapWith(Number),
      done: sql<number>`coalesce(${counts.done},0)`.mapWith(Number),
      weekDone: sql<number>`coalesce(${counts.weekDone},0)`.mapWith(Number),
      weekPoints: sql<number>`coalesce(${counts.weekPoints},0)`.mapWith(Number),
      unestimatedOpen: sql<number>`coalesce(${counts.unestimatedOpen},0)`.mapWith(Number),
      scope: sql<number>`coalesce(${counts.scope},0)`.mapWith(Number),
    })
    .from(project)
    .leftJoin(counts, eq(counts.projectId, project.id))
    .where(accessibleProject)
    .orderBy(
      sql`case when ${project.status} in ('completed','canceled') then 1 else 0 end`,
      sql`case when ${project.health} = 'off_track' then 0 when ${project.health} = 'at_risk' then 1 when ${project.targetDate} < ${today} then 2 when coalesce(${counts.overdue},0) > 0 then 3 else 4 end`,
      asc(project.targetDate),
      asc(project.name),
      asc(project.id),
    )
    .limit(projectLimit);
  const [burn, projectRows, overdue, upcoming, other, sprints, work] = await Promise.all([
    daily,
    projects,
    assignments(sql`${issue.dueDate} < ${today}`),
    assignments(sql`${issue.dueDate} >= ${today} and ${issue.dueDate} < ${nextMonday}`),
    assignments(sql`(${issue.dueDate} is null or ${issue.dueDate} >= ${nextMonday})`),
    activeSprintBurn(database, principal, visible, asOf),
    developerWork(
      database,
      principal,
      { visible, assigned, open, accessibleProject, creditedThisWeek, inWeek },
      timezone,
      link,
    ),
  ]);
  return {
    workspace,
    developer: {
      ...work,
      points: burn.reduce((sum, day) => sum + (day.day >= start ? day.personalPoints : 0), 0),
      previousPoints: burn.reduce(
        (sum, day) => sum + (day.day < start ? day.personalPoints : 0),
        0,
      ),
    },
    sprints: sprints.map((sprint) => ({
      ...sprint,
      url: link(`/sprints?sprint=${sprint.number}&tab=insights&measure=points`),
    })),
    settingsUrl: link('/settings/notifications#email-subscriptions'),
    issuesUrl: link('/my-issues'),
    projectsUrl: link('/projects'),
    projectTotal: projectRows[0]?.total ?? 0,
    period: `${label(start, dateStyle)} – ${label(addDays(monday, -1), { ...dateStyle, year: 'numeric' })} · ${timezone}`,
    days: Array.from({ length: 7 }, (_, offset) => {
      const date = addDays(start, offset);
      const values = burn.find((row) => row.day === date);
      return {
        label: label(date, { weekday: 'short' }),
        issues: values?.issues ?? 0,
        personalPoints: values?.personalPoints ?? 0,
        points: values?.points ?? 0,
      };
    }),
    overdue,
    upcoming,
    assigned: other,
    projects: projectRows.map((row) => ({
      title: row.name,
      url: link(`/projects/${encodeURIComponent(row.slug)}`),
      scope: row.scope,
      overdue: row.overdue,
      done: row.done,
      weekDone: row.weekDone,
      weekPoints: row.weekPoints,
      unestimatedOpen: row.unestimatedOpen,
      status: displayStatus(row.status),
      health: row.health,
      target: row.target
        ? `${row.target < today && !['completed', 'canceled'].includes(row.status) ? 'Past target' : 'Target'} ${label(row.target, dateStyle)}`
        : null,
    })),
  };
}
