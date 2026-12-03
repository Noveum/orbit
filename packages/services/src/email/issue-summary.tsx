import { schema, sql } from '@orbit/db';
import { PRIORITY_LABELS, type Priority } from '@orbit/shared/constants';
import { Link, Section, Text } from '@react-email/components';
import { summarize } from '../markdown/index.ts';
import { mono, mutedStyle, palette } from './layout.tsx';

const { issue, workflowState, project } = schema;
export const emailIssueFields = {
  title: issue.title,
  identifier: issue.identifier,
  due: issue.dueDate,
  state: workflowState.name,
  description: sql<string>`left(${issue.description}, 640)`,
  priority: issue.priority,
  points: issue.estimate,
  project: project.name,
  status: project.status,
};

export function displayStatus(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ');
}

export function emailIssue(
  row: {
    title: string;
    identifier: string;
    due: string | null;
    state: string;
    description: string;
    priority: number;
    points: number | null;
    project: string | null;
    status: string | null;
  },
  url: string,
) {
  const due = row.due
    ? new Date(`${row.due}T12:00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : null;
  return {
    title: row.title,
    identifier: row.identifier,
    description: summarize(row.description, 155),
    due: due ? `Due ${due}` : 'No due date',
    meta: [
      row.state,
      PRIORITY_LABELS[row.priority as Priority],
      row.points === null
        ? 'Unestimated'
        : `${row.points} ${row.points === 1 ? 'point' : 'points'}`,
    ].join(' · '),
    project: row.project && row.status ? `${row.project} · ${displayStatus(row.status)}` : null,
    url,
  };
}

export type EmailIssue = ReturnType<typeof emailIssue>;

export function IssueSummary({ row, overdue }: { row: EmailIssue; overdue?: boolean }) {
  return (
    <Section
      className="rule"
      style={{ borderTop: `1px solid ${palette.border}`, padding: '13px 0' }}
    >
      <Text
        className="muted"
        style={{ ...mutedStyle, fontSize: '12px', fontFamily: mono, marginBottom: '4px' }}
      >
        {row.identifier} ·{' '}
        <span
          className={overdue ? 'danger' : 'muted'}
          style={{ color: overdue ? palette.danger : palette.muted }}
        >
          {row.due}
        </span>
      </Text>
      <Link
        className="link"
        href={row.url}
        style={{
          color: palette.accent,
          fontWeight: 600,
          fontSize: '15px',
          textDecoration: 'underline',
        }}
      >
        {row.title}
      </Link>
      {row.description && (
        <Text
          className="ink"
          style={{ color: palette.text, fontSize: '14px', lineHeight: '1.5', margin: '5px 0' }}
        >
          {row.description}
        </Text>
      )}
      <Text className="muted" style={{ ...mutedStyle, marginTop: '5px' }}>
        {row.meta}
      </Text>
      {row.project && (
        <Text className="muted" style={mutedStyle}>
          Project · {row.project}
        </Text>
      )}
    </Section>
  );
}
