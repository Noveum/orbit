import { schema, sql } from '@orbit/db';
import { PRIORITY_LABELS, type Priority } from '@orbit/shared/constants';
import { Link, Text } from '@react-email/components';
import { summarize } from '../markdown/index.ts';
import { Fields, mono, mutedStyle, Panel, palette } from './layout.tsx';

const { issue, workflowState, project } = schema;
export const emailIssueFields = {
  title: issue.title,
  identifier: issue.identifier,
  due: issue.dueDate,
  state: workflowState.name,
  description: sql<string>`left(${issue.description}, 640)`,
  priority: issue.priority,
  points: issue.estimate,
  updated: issue.updatedAt,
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
    updated: Date;
    project: string | null;
    status: string | null;
  },
  url: string,
  timezone = 'UTC',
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
    state: row.state,
    priority: PRIORITY_LABELS[row.priority as Priority] ?? 'No priority',
    estimate:
      row.points === null
        ? 'Unestimated'
        : `${row.points} ${row.points === 1 ? 'point' : 'points'}`,
    updated: row.updated.toLocaleDateString('en-US', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }),
    project: row.project && row.status ? `${row.project} · ${displayStatus(row.status)}` : null,
    url,
  };
}

export type EmailIssue = ReturnType<typeof emailIssue>;

export function IssueSummary({ row, overdue }: { row: EmailIssue; overdue?: boolean }) {
  return (
    <Panel>
      <table
        width="100%"
        role="presentation"
        cellPadding="0"
        cellSpacing="0"
        style={{ marginBottom: '6px' }}
      >
        <tbody>
          <tr>
            <td className="muted" style={{ ...mutedStyle, fontSize: '12px', fontFamily: mono }}>
              {row.identifier}
            </td>
            <td
              align="right"
              className={overdue ? 'danger' : 'muted'}
              style={{
                ...mutedStyle,
                color: overdue ? palette.danger : palette.muted,
                fontSize: '12px',
              }}
            >
              {row.due}
            </td>
          </tr>
        </tbody>
      </table>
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
          style={{ color: palette.text, fontSize: '14px', lineHeight: '1.5', margin: '5px 0 10px' }}
        >
          {row.description}
        </Text>
      )}
      <Fields
        items={[
          { label: 'Status', value: row.state },
          { label: 'Priority', value: row.priority },
          { label: 'Estimate', value: row.estimate },
        ]}
      />
      <Text className="muted" style={{ ...mutedStyle, marginTop: '7px', fontSize: '12px' }}>
        {row.project && (
          <>
            Project · {row.project}
            <br />
          </>
        )}
        Updated {row.updated}
      </Text>
    </Panel>
  );
}
