import { Img, Text } from '@react-email/components';
import { type BurnDay, burnChartId, burnScale } from './burn-line.ts';
import { mono, mutedStyle, palette } from './layout.tsx';

const rows = [
  { label: 'Team', key: 'points' },
  { label: 'You', key: 'personalPoints' },
  { label: 'Issues', key: 'issues' },
] as const;
const labelStyle = { ...mutedStyle, fontSize: '11px' };
export const tableStyle = {
  width: '100%',
  tableLayout: 'fixed',
  borderCollapse: 'collapse',
} as const;
const axisWidth = 43;

export function Plot({
  id,
  ceiling,
  actual,
  comparison,
}: {
  id: string;
  ceiling: number;
  actual: string;
  comparison: string;
}) {
  return (
    <>
      <Text
        data-skip-in-text="true"
        className="muted"
        style={{ ...labelStyle, margin: '8px 0 9px' }}
      >
        <span className="link" style={{ color: palette.accent }}>
          ●
        </span>{' '}
        {actual} (solid)
        {'　'}
        <span className="success" style={{ color: palette.success }}>
          ◆
        </span>{' '}
        {comparison} (dashed)
      </Text>
      <table
        data-skip-in-text="true"
        role="presentation"
        cellPadding="0"
        cellSpacing="0"
        style={tableStyle}
      >
        <tbody>
          {[ceiling, ceiling / 2, 0].map((tick, i) => (
            <tr key={tick}>
              <td
                width={axisWidth}
                align="right"
                className="muted"
                style={{
                  ...labelStyle,
                  verticalAlign: (['top', 'middle', 'bottom'] as const)[i],
                }}
              >
                <span style={{ paddingRight: '5px' }}>{tick}</span>
              </td>
              {i === 0 && (
                <td rowSpan={3}>
                  <Img
                    src={`cid:${id}`}
                    alt={`${actual} and ${comparison}. Values follow below.`}
                    width="438"
                    style={{ display: 'block', width: '100%', height: 'auto' }}
                  />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function BurnChart({ days }: { days: BurnDay[] }) {
  const ceiling = burnScale(days);
  return (
    <>
      <Text
        className="ink"
        style={{ ...mutedStyle, color: palette.text, fontWeight: 600, margin: '14px 0 4px' }}
      >
        Completed points per day
      </Text>
      <Plot id={burnChartId} ceiling={ceiling} actual="Team" comparison="You" />
      <table
        data-text-format="dataTable"
        aria-label="Daily completions"
        cellPadding="0"
        cellSpacing="0"
        style={{ ...tableStyle, textAlign: 'center' }}
      >
        <thead>
          <tr>
            <th
              scope="col"
              align="left"
              className="muted"
              style={{ ...labelStyle, width: axisWidth }}
            >
              Day
            </th>
            {days.map((day) => (
              <th
                key={day.label}
                scope="col"
                className="muted"
                style={{ ...labelStyle, padding: '4px 0' }}
              >
                {day.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, key }) => (
            <tr key={key}>
              <th
                scope="row"
                align="left"
                className="rule muted"
                style={{
                  ...labelStyle,
                  borderTop: `1px solid ${palette.border}`,
                  padding: '3px 0',
                }}
              >
                {label}
              </th>
              {days.map((day) => (
                <td
                  key={day.label}
                  className="ink rule"
                  style={{
                    fontFamily: mono,
                    fontSize: '12px',
                    color: palette.text,
                    borderTop: `1px solid ${palette.border}`,
                  }}
                >
                  {day[key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
