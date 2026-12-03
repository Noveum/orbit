import { Button, Heading, Img, Link, Section, Text } from '@react-email/components';
import { render, toPlainText } from '@react-email/render';
import type { CSSProperties } from 'react';
import { burnChartId, burnLine } from './burn-line.ts';
import { type EmailIssue, IssueSummary } from './issue-summary.tsx';
import { buttonStyle, Layout, mono, mutedStyle, palette } from './layout.tsx';
import type { EmailContent } from './templates.tsx';

interface WeeklyRow {
  title: string;
  meta: string;
  url: string;
}

export interface WeeklyList {
  total: number;
  rows: EmailIssue[];
}

export interface WeeklyReport {
  workspace: string;
  personalPoints: number;
  period: string;
  days: { label: string; issues: number; points: number }[];
  projectTotal: number;
  projects: (WeeklyRow & { done: number; scope: number; overdue: number })[];
  overdue: WeeklyList;
  upcoming: WeeklyList;
  assigned: WeeklyList;
  settingsUrl: string;
  issuesUrl: string;
  projectsUrl: string;
}

const rule = `1px solid ${palette.border}`;
const rowStyle = { borderTop: rule, padding: '13px 0' };
const linkStyle = {
  color: palette.accent,
  fontSize: '15px',
  fontWeight: 600,
  textDecoration: 'underline',
};
const labelStyle = { ...mutedStyle, fontSize: '12px', fontFamily: mono };
const chartTable: CSSProperties = {
  width: '100%',
  tableLayout: 'fixed',
  borderCollapse: 'collapse',
  textAlign: 'center',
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

export async function weeklyEmail(report: WeeklyReport): Promise<EmailContent> {
  const subject = `Your week in ${report.workspace}`.slice(0, 255);
  const issues = report.days.reduce((total, day) => total + day.issues, 0);
  const points = report.days.reduce((total, day) => total + day.points, 0);
  const html = await render(
    <Layout
      category="Weekly report"
      heading={subject}
      preview={`${points} points completed · ${report.overdue.total} overdue · ${report.upcoming.total} due this week`}
      footer={
        <Link className="link" style={{ color: palette.accent }} href={report.settingsUrl}>
          Manage weekly emails
        </Link>
      }
    >
      <Text className="muted" style={mutedStyle}>
        {report.period}
      </Text>
      <SectionTitle>Team burn</SectionTitle>
      <Section className="rule" style={{ border: rule, borderRadius: '8px', padding: '16px' }}>
        <Text
          className="ink"
          style={{
            fontSize: '24px',
            lineHeight: '1.2',
            color: palette.text,
            fontWeight: 600,
            margin: '0 0 4px',
          }}
        >
          {points} points completed
        </Text>
        <Text className="muted" style={mutedStyle}>
          {issues} {issues === 1 ? 'issue' : 'issues'} completed across your teams. Your
          contribution was {report.personalPoints}{' '}
          {report.personalPoints === 1 ? 'point' : 'points'}.
        </Text>
        <Text className="muted" style={{ ...labelStyle, margin: '16px 0 4px' }}>
          Points per day
        </Text>
        <Img
          src={`cid:${burnChartId}`}
          alt="Daily completed points. Exact values follow."
          width="496"
          style={{ display: 'block', width: '100%', height: 'auto' }}
        />
        <table aria-label="Completed points by day" style={chartTable}>
          <thead>
            <tr>
              {report.days.map((day) => (
                <th
                  key={day.label}
                  scope="col"
                  className="muted"
                  style={{ ...mutedStyle, fontSize: '11px', fontWeight: 500 }}
                >
                  {day.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {report.days.map((day) => (
                <td
                  key={day.label}
                  className="ink"
                  style={{ color: palette.text, fontFamily: mono, fontSize: '12px' }}
                >
                  {day.points}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </Section>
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
      <Button
        className="fill"
        style={{ ...buttonStyle, marginTop: '12px' }}
        href={report.issuesUrl}
      >
        View my issues
      </Button>
      <SectionTitle>{`Team projects (${report.projectTotal})`}</SectionTitle>
      {report.projectTotal > report.projects.length && (
        <Text className="muted" style={{ ...mutedStyle, marginBottom: '12px' }}>
          Showing {report.projects.length} of {report.projectTotal}, with active projects needing
          attention first.
        </Text>
      )}
      {report.projects.map((row) => (
        <Section key={row.url} className="rule" style={rowStyle}>
          <Link className="link" href={row.url} style={linkStyle}>
            {row.title}
          </Link>
          <Text className="muted" style={{ ...mutedStyle, margin: '4px 0' }}>
            {row.meta}
          </Text>
          <Text className="ink" style={{ ...mutedStyle, color: palette.text }}>
            {row.done} of {row.scope} issues complete ·{' '}
            <span
              className={row.overdue ? 'danger' : 'muted'}
              style={{ color: row.overdue ? palette.danger : palette.muted }}
            >
              {row.overdue} overdue
            </span>
          </Text>
        </Section>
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
    attachments: [burnLine(report.days.map((day) => day.points))],
  };
}
