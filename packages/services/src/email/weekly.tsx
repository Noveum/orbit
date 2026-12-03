import { Button, Column, Heading, Link, Row, Section, Text } from '@react-email/components';
import { render, toPlainText } from '@react-email/render';
import { buttonStyle, Layout, mono, mutedStyle, palette } from './layout.tsx';
import type { EmailContent } from './templates.tsx';

export interface WeeklyRow {
  title: string;
  meta: string;
  url: string;
}

export interface WeeklyList {
  total: number;
  rows: WeeklyRow[];
}

export interface WeeklyReport {
  workspace: string;
  personalPoints: number;
  period: string;
  days: { label: string; issues: number; points: number }[];
  projects: {
    total: number;
    rows: (WeeklyRow & { done: number; scope: number; overdue: number })[];
  };
  overdue: WeeklyList;
  upcoming: WeeklyList;
  assigned: WeeklyList;
  appUrl: string;
}

const horizontalRule = `1px solid ${palette.border}`;

function Meter({ value, max }: { value: number; max: number }) {
  const width = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <table
      role="presentation"
      width="100%"
      cellSpacing="0"
      cellPadding="0"
      style={{ tableLayout: 'fixed' }}
    >
      <tbody>
        <tr>
          {width > 0 && (
            <td
              className="fill"
              width={`${width}%`}
              style={{ backgroundColor: palette.accent, height: '6px', fontSize: 0, lineHeight: 0 }}
            >
               
            </td>
          )}
          {width < 100 && (
            <td
              className="tint"
              width={`${100 - width}%`}
              style={{
                backgroundColor: palette.accentSoft,
                height: '6px',
                fontSize: 0,
                lineHeight: 0,
              }}
            >
               
            </td>
          )}
        </tr>
      </tbody>
    </table>
  );
}

function SectionTitle({ children }: { children: string }) {
  return (
    <Heading
      as="h2"
      className="ink"
      style={{
        fontSize: '17px',
        fontWeight: 600,
        color: palette.text,
        letterSpacing: '-0.3px',
        margin: '26px 0 10px',
      }}
    >
      {children}
    </Heading>
  );
}

function Item({ row }: { row: WeeklyRow }) {
  return (
    <>
      <Link
        className="ink"
        href={row.url}
        style={{
          fontSize: '14px',
          fontWeight: 600,
          color: palette.text,
          textDecoration: 'underline',
        }}
      >
        {row.title}
      </Link>
      <Text className="muted" style={mutedStyle}>
        {row.meta}
      </Text>
    </>
  );
}

function WorkList({ title, list, empty }: { title: string; list: WeeklyList; empty: string }) {
  return (
    <Section>
      <SectionTitle>{`${title} (${list.total})`}</SectionTitle>
      {list.rows.map((row) => (
        <Section
          className="rule"
          key={row.url}
          style={{ padding: '8px 0', borderTop: horizontalRule }}
        >
          <Item row={row} />
        </Section>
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
  const peak = Math.max(...report.days.map((day) => day.points), 1);
  const html = await render(
    <Layout
      category="Weekly report"
      heading={subject}
      preview={`${points} points completed · ${report.overdue.total} overdue · ${report.upcoming.total} due this week`}
      footer={
        <Link
          className="link"
          style={{ color: palette.accent }}
          href={new URL('/settings/notifications', report.appUrl).href}
        >
          Manage weekly emails
        </Link>
      }
    >
      <Text className="muted" style={mutedStyle}>
        {report.period}
      </Text>
      <SectionTitle>Team burn</SectionTitle>
      <Section
        className="rule"
        style={{ border: horizontalRule, borderRadius: '8px', padding: '15px' }}
      >
        <Text
          className="ink"
          style={{ fontSize: '22px', color: palette.text, fontWeight: 600, margin: '0 0 4px' }}
        >
          {points} points completed
        </Text>
        <Text className="muted" style={{ ...mutedStyle, marginBottom: '14px' }}>
          {issues} {issues === 1 ? 'issue' : 'issues'} completed across your teams. Your
          contribution was {report.personalPoints}{' '}
          {report.personalPoints === 1 ? 'point' : 'points'}. Unestimated issues contribute zero
          points.
        </Text>
        {report.days.map((day) => (
          <Row key={day.label}>
            <Column
              className="muted"
              style={{ ...mutedStyle, fontFamily: mono, width: '44px', padding: '3px 0' }}
            >
              {day.label}
            </Column>
            <Column>
              <Meter value={day.points} max={peak} />
            </Column>
            <Column
              className="ink"
              align="right"
              style={{ fontFamily: mono, fontSize: '12px', color: palette.text, width: '62px' }}
            >
              {day.points} pts
            </Column>
          </Row>
        ))}
      </Section>
      <WorkList title="Your overdue issues" list={report.overdue} empty="Nothing past due." />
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
        href={new URL('/my-issues', report.appUrl).href}
      >
        View my issues
      </Button>
      <SectionTitle>{`Team projects (${report.projects.total})`}</SectionTitle>
      {report.projects.rows.map((row) => (
        <Section
          key={row.url}
          className="rule"
          style={{ borderTop: horizontalRule, padding: '10px 0' }}
        >
          <Item row={row} />
          <Text className="muted" style={{ ...mutedStyle, margin: '5px 0' }}>
            {row.done} of {row.scope} issues complete ·{' '}
            <span
              className={row.overdue ? 'danger' : 'muted'}
              style={{ color: row.overdue ? palette.danger : palette.muted }}
            >
              {row.overdue} overdue
            </span>
          </Text>
          <Meter value={row.done} max={row.scope} />
        </Section>
      ))}
      {report.projects.total === 0 && (
        <Text className="muted" style={mutedStyle}>
          No projects in view.
        </Text>
      )}
      {report.projects.total > report.projects.rows.length && (
        <Link
          className="link"
          style={{ color: palette.accent }}
          href={new URL('/projects', report.appUrl).href}
        >
          View all {report.projects.total} projects
        </Link>
      )}
    </Layout>,
  );
  return { subject, html, text: toPlainText(html) };
}
