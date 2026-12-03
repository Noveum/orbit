import { and, asc, count, eq, isNull, type SQL, schema, sql } from '@orbit/db';
import type { WeeklyList, WeeklyReport } from '@orbit/services/email';
import { assertCan, type Principal } from '@orbit/shared/policy';
import { issueFilterSchema } from '@orbit/shared/validators';
import { completionAttributionPerson } from '../analytics/person-attribution.ts';
import type { Executor } from '../internal.ts';
import { addDays } from '../work/issue-predicates.ts';
import { buildIssueWhere } from '../work/issue-query.ts';
import { visibleProjectFilter } from '../work/project-service.ts';

const { issue, workflowState, project } = schema;
const limit = 8;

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
  const daily = database
    .select({
      day,
      issues: count(),
      personalPoints:
        sql<number>`coalesce(sum(${issue.estimate}) filter (where ${completionAttributionPerson()} = ${principal.userId}),0)`.mapWith(
          Number,
        ),
      points: sql<number>`coalesce(sum(${issue.estimate}),0)`.mapWith(Number),
    })
    .from(issue)
    .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
    .where(
      and(
        visible,
        eq(workflowState.category, 'completed'),
        sql`${issue.completedAt} >= (${start}::date::timestamp at time zone ${timezone}) and ${issue.completedAt} < (${monday}::date::timestamp at time zone ${timezone})`,
      ),
    )
    .groupBy(sql`1`);
  const total = sql<number>`count(*) over ()`.mapWith(Number);
  const nextMonday = addDays(monday, 7);
  async function assignments(bucket: SQL): Promise<WeeklyList> {
    const rows = await database
      .select({
        title: issue.title,
        id: issue.identifier,
        due: issue.dueDate,
        state: workflowState.name,
        total,
      })
      .from(issue)
      .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
      .where(and(assigned, open, bucket))
      .orderBy(
        asc(issue.dueDate),
        sql`nullif(${issue.priority},0) asc nulls last`,
        asc(issue.identifier),
      )
      .limit(limit);
    return {
      total: rows[0]?.total ?? 0,
      rows: rows.map((row) => ({
        title: `${row.id} · ${row.title}`,
        meta: [row.state, row.due === null ? 'No due date' : `Due ${row.due}`].join(' · '),
        url: new URL(`/issue/${encodeURIComponent(row.id)}`, appUrl).href,
      })),
    };
  }
  const counts = database
    .select({
      projectId: issue.projectId,
      scope: count().as('scope'),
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
      name: project.name,
      slug: project.slug,
      status: project.status,
      health: project.health,
      target: project.targetDate,
      total,
      overdue: sql<number>`coalesce(${counts.overdue},0)`.mapWith(Number),
      done: sql<number>`coalesce(${counts.done},0)`.mapWith(Number),
      scope: sql<number>`coalesce(${counts.scope},0)`.mapWith(Number),
    })
    .from(project)
    .leftJoin(counts, eq(counts.projectId, project.id))
    .where(
      and(
        eq(project.organizationId, principal.organizationId),
        isNull(project.archivedAt),
        visibleProjectFilter(principal),
      ),
    )
    .orderBy(
      sql`case when ${project.status} in ('completed','canceled') then 1 else 0 end`,
      asc(project.targetDate),
      asc(project.name),
      asc(project.id),
    )
    .limit(limit);
  const [burn, projectRows, overdue, upcoming, other] = await Promise.all([
    daily,
    projects,
    assignments(sql`${issue.dueDate} < ${today}`),
    assignments(sql`${issue.dueDate} >= ${today} and ${issue.dueDate} < ${nextMonday}`),
    assignments(sql`(${issue.dueDate} is null or ${issue.dueDate} >= ${nextMonday})`),
  ]);
  const label = (date: string, options: Intl.DateTimeFormatOptions) =>
    new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
  const dateStyle = { month: 'short', day: 'numeric' } as const;
  return {
    workspace,
    appUrl,
    period: `${label(start, dateStyle)} – ${label(addDays(monday, -1), { ...dateStyle, year: 'numeric' })} · ${timezone}`,
    personalPoints: burn.reduce((sum, row) => sum + row.personalPoints, 0),
    days: Array.from({ length: 7 }, (_, offset) => {
      const date = addDays(start, offset);
      const values = burn.find((row) => row.day === date);
      return {
        label: label(date, { weekday: 'short' }),
        issues: values?.issues ?? 0,
        points: values?.points ?? 0,
      };
    }),
    overdue,
    upcoming,
    assigned: other,
    projects: {
      total: projectRows[0]?.total ?? 0,
      rows: projectRows.map((row) => ({
        title: row.name,
        url: new URL(`/projects/${encodeURIComponent(row.slug)}`, appUrl).href,
        scope: row.scope,
        overdue: row.overdue,
        done: row.done,
        meta: [
          row.status.replaceAll('_', ' '),
          row.health.replaceAll('_', ' '),
          ...(row.target
            ? [
                `${row.target < today && !['completed', 'canceled'].includes(row.status) ? 'Past target' : 'Target'} ${row.target}`,
              ]
            : []),
        ].join(' · '),
      })),
    },
  };
}
