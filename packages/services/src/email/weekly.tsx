import { Heading, Link, Section, Text } from '@react-email/components';
import { render, toPlainText } from '@react-email/render';
import { BurnChart } from './burn-chart.tsx';
import { type BurnDay, burnLine } from './burn-line.ts';
import { DeveloperSummary, type DeveloperWeek, quantity } from './developer-week.tsx';
import { displayStatus, type EmailIssue, IssueSummary } from './issue-summary.tsx';
import { ActionButton, Fields, Layout, mutedStyle, Panel, palette } from './layout.tsx';
import { SprintCard, type SprintReport, sprintPlot } from './sprint-burn.tsx';
import type { EmailContent } from './templates.tsx';

export type { DeveloperWeek, DeveloperWork } from './developer-week.tsx';

interface WeeklyProject {
  title: string;
  status: string;
  health: string;
  target: string | null;
  done: number;
  scope: number;
  overdue: number;
  weekDone: number;
  weekPoints: number;
  unestimatedOpen: number;
  url: string;
}

export interface WeeklyList {
  total: number;
  rows: EmailIssue[];
}

export interface WeeklyReport {
  workspace: string;
  period: string;
  days: BurnDay[];
  developer: DeveloperWeek;
  sprints?: SprintReport[];
  projectTotal: number;
  projects: WeeklyProject[];
  overdue: WeeklyList;
  upcoming: WeeklyList;
  assigned: WeeklyList;
  settingsUrl: string;
  issuesUrl: string;
  projectsUrl: string;
}

const linkStyle = {
  color: palette.accent,
  fontSize: '15px',
  fontWeight: 600,
  textDecoration: 'underline',
};
function SectionTitle({ children }: { children: string }) {
  return (
    <Heading
      as="h2"
      className="ink"
      style={{
        fontSize: '19px',
        fontWeight: 600,
        color: palette.text,
        letterSpacing: '-0.4px',
        margin: '28px 0 10px',
      }}
    >
      {children}
    </Heading>
  );
}

function WorkList({
  title,
  list,
  empty,
  overdue,
}: {
  title: string;
  list: WeeklyList;
  empty: string;
  overdue?: boolean;
}) {
  return (
    <Section>
      <SectionTitle>{`${title} (${list.total})`}</SectionTitle>
      {list.rows.map((row) => (
        <IssueSummary key={row.url} row={row} overdue={overdue === true} />
      ))}
      {list.total === 0 && (
        <Text className="muted" style={mutedStyle}>
          {empty}
        </Text>
      )}
      {list.total > list.rows.length && (
        <Text className="muted" style={mutedStyle}>
          Showing {list.rows.length} of {list.total} issues.
        </Text>
      )}
    </Section>
  );
}

const healthTones = { on_track: 'success', at_risk: 'warning', off_track: 'danger' } as const;

function ProjectCard({ project }: { project: WeeklyProject }) {
  const tone = Object.hasOwn(healthTones, project.health)
    ? healthTones[project.health as keyof typeof healthTones]
    : 'muted';
  return (
    <Panel>
      <table width="100%" role="presentation" cellPadding="0" cellSpacing="0">
        <tbody>
          <tr>
            <td style={{ verticalAlign: 'top' }}>
              <Link className="link" style={linkStyle} href={project.url}>
                {project.title}
              </Link>
            </td>
            <td width="76" align="right" style={{ verticalAlign: 'top' }}>
              <strong className={tone} style={{ fontSize: '12px', color: palette[tone] }}>
                {displayStatus(project.health)}
              </strong>
            </td>
          </tr>
        </tbody>
      </table>
      <Text className="muted" style={{ ...mutedStyle, margin: '4px 0 10px' }}>
        {project.status}
        {project.target && ` · ${project.target}`}
      </Text>
      <Fields
        items={[
          {
            label: 'Complete',
            value: project.scope
              ? `${Math.round((100 * project.done) / project.scope)}%`
              : 'No issues',
          },
          { label: 'Issues done', value: `${project.done} of ${project.scope}` },
          { label: 'Overdue', value: project.overdue },
        ]}
      />
      <p className="muted" style={{ ...mutedStyle, marginTop: '7px' }}>
        Last week · {quantity(project.weekDone, 'issue')} closed ·{' '}
        {quantity(project.weekPoints, 'estimated point')}
        <br />
        {quantity(project.unestimatedOpen, 'open issue')}{' '}
        {project.unestimatedOpen === 1 ? 'needs' : 'need'} an estimate.
      </p>
    </Panel>
  );
}

export async function weeklyEmail(report: WeeklyReport): Promise<EmailContent> {
  const subject = `Your week in ${report.workspace}`.slice(0, 255);
  const issues = report.days.reduce((total, day) => total + day.issues, 0);
  const points = report.days.reduce((total, day) => total + day.points, 0);
  const sprints = (report.sprints ?? []).map((sprint) => ({ sprint, ...sprintPlot(sprint) }));
  const html = await render(
    <Layout
      category="Weekly report"
      heading={subject}
      preview={`${quantity(report.developer.completed.total, 'completion')} · ${quantity(report.developer.points, 'point')} credited to you · ${report.upcoming.total} due this week`}
      footer={
        <Link className="link" style={{ color: palette.accent }} href={report.settingsUrl}>
          Manage or unsubscribe from weekly emails
        </Link>
      }
    >
      <Text className="muted" style={mutedStyle}>
        {report.period}
      </Text>
      <SectionTitle>Your work last week</SectionTitle>
      <DeveloperSummary week={report.developer} />
      <SectionTitle>Team burn</SectionTitle>
      <Panel>
        <Fields
          large
          items={[
            { label: 'Team points', value: points },
            { label: 'Your points', value: report.developer.points },
            { label: 'Issues done', value: issues },
          ]}
        />
        <BurnChart days={report.days} />
      </Panel>
      {sprints.length > 0 && <SectionTitle>Sprint burndown</SectionTitle>}
      {sprints.map(({ sprint, ceiling, attachment }) => (
        <SprintCard
          key={sprint.number}
          sprint={sprint}
          ceiling={ceiling}
          chartId={attachment.contentId}
        />
      ))}
      <WorkList
        title="Your overdue issues"
        list={report.overdue}
        empty="Nothing past due."
        overdue
      />
      <WorkList
        title="Due this week"
        list={report.upcoming}
        empty="No assignments due this week."
      />
      <WorkList
        title="Your other assignments"
        list={report.assigned}
        empty="No other open assignments."
      />
      <ActionButton href={report.issuesUrl}>View my issues</ActionButton>
      <SectionTitle>{`Team projects (${report.projectTotal})`}</SectionTitle>
      {report.projectTotal > report.projects.length && (
        <Text className="muted" style={{ ...mutedStyle, marginBottom: '12px' }}>
          Showing {report.projects.length} of {report.projectTotal}, with active projects needing
          attention first.
        </Text>
      )}
      {report.projects.map((project) => (
        <ProjectCard key={project.url} project={project} />
      ))}
      {report.projectTotal === 0 ? (
        <Text className="muted" style={mutedStyle}>
          No projects in view.
        </Text>
      ) : (
        <Link className="link" style={linkStyle} href={report.projectsUrl}>
          View all {report.projectTotal} {report.projectTotal === 1 ? 'project' : 'projects'}
        </Link>
      )}
    </Layout>,
  );
  return {
    subject,
    html,
    text: toPlainText(html),
    attachments: [
      burnLine(report.days),
      ...sprints
        .filter(({ sprint }) => sprint.days.some((day) => day.remaining !== null))
        .map((entry) => entry.attachment),
    ],
  };
}
