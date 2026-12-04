import { Link, Text } from '@react-email/components';
import { Plot, tableStyle } from './burn-chart.tsx';
import { chartScale, lineAttachment } from './burn-line.ts';
import { Fields, mutedStyle, Panel, palette } from './layout.tsx';

export interface SprintReport {
  number: number;
  name: string;
  url: string;
  actualPace: number | null;
  unestimated: number;
  days: {
    date: string;
    calendarDay: number;
    remaining: number | null;
    ideal: number;
    scope: number | null;
  }[];
}

function shortDate(date: string) {
  return new Date(`${date}T12:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function sprintPlot(sprint: SprintReport) {
  const samples = sprint.days.map((day) => ({
    at: day.calendarDay,
    actual: day.remaining,
    comparison: day.ideal,
  }));
  return {
    ceiling: chartScale(samples),
    attachment: lineAttachment(
      samples,
      `sprint-${sprint.number}@orbit`,
      `sprint-${sprint.number}.png`,
    ),
  };
}

export function SprintCard({
  sprint,
  ceiling,
  chartId,
}: {
  sprint: SprintReport;
  ceiling: number;
  chartId: string;
}) {
  const first = sprint.days[0];
  const last = sprint.days.at(-1);
  const observed = sprint.days.filter((day) => day.remaining !== null);
  const baseline = observed[0];
  const current = observed.at(-1);
  const cell = {
    ...mutedStyle,
    fontSize: '12px',
    padding: '5px 4px',
    borderBottom: `1px solid ${palette.border}`,
  };
  return (
    <Panel>
      <Link className="link" href={sprint.url} style={{ color: palette.accent, fontWeight: 600 }}>
        {sprint.name}
      </Link>
      {first && last && (
        <Text className="muted" style={{ ...mutedStyle, margin: '4px 0 10px' }}>
          {shortDate(first.date)} to {shortDate(last.date)} · estimate points
        </Text>
      )}
      {current ? (
        <>
          <Fields
            items={[
              { label: 'Scope', value: current.scope ?? 0 },
              { label: 'Remaining', value: current.remaining ?? 0 },
              { label: 'Ideal remaining', value: Math.round(current.ideal * 10) / 10 },
            ]}
          />
          {baseline && (
            <Text className="muted" style={{ ...mutedStyle, margin: '8px 0' }}>
              First observed scope on {shortDate(baseline.date)} · {baseline.scope} pts
              <br />
              Completed in scope · {(current.scope ?? 0) - (current.remaining ?? 0)} pts
              {sprint.actualPace != null &&
                ` · ${sprint.actualPace.toFixed(1)} pts per working day`}
              {sprint.unestimated > 0 && (
                <>
                  <br />
                  {sprint.unestimated} {sprint.unestimated === 1 ? 'issue has' : 'issues have'} no
                  estimate. Sprint Insights counts each as 1 point.
                </>
              )}
            </Text>
          )}
          <Plot id={chartId} ceiling={ceiling} actual="Remaining" comparison="Ideal" />
          {first && last && (
            <table role="presentation" width="100%" cellPadding="0" cellSpacing="0">
              <tbody>
                <tr>
                  <td
                    className="muted"
                    style={{ ...mutedStyle, paddingLeft: '43px', fontSize: '11px' }}
                  >
                    {shortDate(first.date)}
                  </td>
                  <td align="right" className="muted" style={{ ...mutedStyle, fontSize: '11px' }}>
                    {shortDate(last.date)}
                  </td>
                </tr>
              </tbody>
            </table>
          )}
          <Text className="muted" style={{ ...mutedStyle, margin: '8px 0' }}>
            Actual through {shortDate(current.date)}. The dashed line follows the sprint’s
            working-day plan.
          </Text>
          <table
            aria-label="Recent sprint burndown"
            data-text-format="dataTable"
            cellSpacing="0"
            cellPadding="0"
            style={tableStyle}
          >
            <thead>
              <tr>
                {['Date', 'Remaining', 'Ideal'].map((label, i) => (
                  <th
                    className="muted rule"
                    scope="col"
                    key={label}
                    align={i === 0 ? 'left' : 'right'}
                    style={cell}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {observed.slice(-5).map((day) => (
                <tr key={day.date}>
                  <th
                    className="muted rule"
                    scope="row"
                    align="left"
                    style={{ ...cell, fontWeight: 500 }}
                  >
                    {shortDate(day.date)}
                  </th>
                  {[day.remaining, Math.round(day.ideal * 10) / 10].map((value, i) => (
                    <td
                      key={i === 0 ? 'remaining' : 'ideal'}
                      className="ink rule"
                      align="right"
                      style={{ ...cell, color: palette.text }}
                    >
                      {value}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <Text className="muted" style={mutedStyle}>
          Sprint history is not yet available.
        </Text>
      )}
    </Panel>
  );
}
