import { Link } from '@react-email/components';
import { Fields, mutedStyle, palette } from './layout.tsx';

export interface DeveloperWork {
  identifier: string;
  title: string;
  url: string;
  project: string | null;
  estimate: number | null;
  detail: string;
}

interface DeveloperWorkList {
  total: number;
  rows: DeveloperWork[];
}

export interface DeveloperWeek {
  completed: DeveloperWorkList;
  workedOn: DeveloperWorkList;
  unestimated: DeveloperWorkList;
  points: number;
  previousPoints: number;
  unestimatedCompleted: number;
  openCount: number;
  openPoints: number;
}

export function quantity(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

function WorkHighlights({ title, list }: { title: string; list: DeveloperWorkList }) {
  if (list.total === 0) return null;
  const rows = list.rows.slice(0, 3);
  return (
    <>
      <h3 className="ink" style={{ color: palette.text, margin: '16px 0 4px', fontSize: '15px' }}>
        {title} ({list.total})
      </h3>
      <ul style={{ margin: 0, paddingLeft: '19px' }}>
        {rows.map((row) => (
          <li key={row.url} className="muted" style={{ ...mutedStyle, margin: '0 0 6px' }}>
            <Link
              className="link"
              style={{ color: palette.accent, fontWeight: 600 }}
              href={row.url}
            >
              {row.identifier} · {row.title}
            </Link>
            <br />
            {[
              row.detail,
              row.project,
              row.estimate === null ? 'Unestimated' : quantity(row.estimate, 'point'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </li>
        ))}
      </ul>
      {list.total > rows.length && (
        <p className="muted" style={mutedStyle}>
          Showing {rows.length} of {list.total} issues.
        </p>
      )}
    </>
  );
}

export function DeveloperSummary({ week }: { week: DeveloperWeek }) {
  const change = week.points - week.previousPoints;
  const comparison =
    change === 0
      ? 'Unchanged'
      : `${change > 0 ? 'Up' : 'Down'} ${quantity(Math.abs(change), 'point')}`;
  const rate = (week.points / 7).toLocaleString('en-US', { maximumFractionDigits: 2 });
  return (
    <>
      <Fields
        large
        items={[
          { label: 'Completed points', value: week.points },
          { label: 'Previous week', value: week.previousPoints },
          { label: 'Week over week', value: comparison },
        ]}
      />
      <p className="muted" style={{ ...mutedStyle, margin: '8px 0' }}>
        Your burn rate averaged {rate} {rate === '1' ? 'point' : 'points'} per calendar day across
        all 7 days.
        {week.unestimatedCompleted > 0 &&
          ` ${quantity(week.unestimatedCompleted, 'completed issue')} had no estimate.`}
      </p>
      {week.completed.total === 0 && (
        <p className="muted" style={mutedStyle}>
          No completions credited to you last week.
        </p>
      )}
      <WorkHighlights title="Completions credited to you" list={week.completed} />
      <WorkHighlights title="Other issues you worked on" list={week.workedOn} />
      <h3 className="ink" style={{ color: palette.text, margin: '18px 0 4px', fontSize: '15px' }}>
        Your open work now
      </h3>
      <p className="muted" style={mutedStyle}>
        {quantity(week.openCount, 'assigned issue')} ·{' '}
        {quantity(week.openPoints, 'estimated point')} · {week.unestimated.total} unestimated
      </p>
      <WorkHighlights title="Open issues needing an estimate" list={week.unestimated} />
    </>
  );
}
