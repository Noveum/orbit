import { expect, it } from 'bun:test';
import { workspaceEmailUrl } from '@orbit/shared/utils';
import { decode } from 'fast-png';
import { weeklyEmail } from '../../src/email/index.ts';
import { emailIssue } from '../../src/email/issue-summary.tsx';

it('keeps a full report readable with and without the chart attachment', async () => {
  const link = (path: string) =>
    workspaceEmailUrl('https://orbit.noveum.ai', '019b1a70-de00-7000-8000-000000000007', path);
  const assignments = (offset: number) => ({
    total: 53,
    rows: Array.from({ length: 4 }, (_, i) => {
      const identifier = `ENG-${offset + i}`;
      return emailIssue(
        {
          identifier,
          title: 'Review the cross-workspace permission migration before the next release',
          description: 'Review the migration checklist and notify workspace owners. '.repeat(4),
          due: '2026-12-04',
          state: 'In progress',
          priority: 2,
          points: 0,
          project: 'Workspace permissions',
          status: 'in_progress',
          updated: new Date('2026-12-01T00:45:00Z'),
        },
        link(`/issue/${identifier}`),
        'America/Los_Angeles',
      );
    }),
  });
  const highlights = (offset: number, estimate: number | null, detail: string, total: number) => ({
    total,
    rows: Array.from({ length: 4 }, (_, i) => ({
      identifier: `DEV-${offset + i}`,
      title: `Check access for the workspace migration ${offset + i}`,
      project: 'Workspace permissions',
      estimate,
      detail,
      url: link(`/issue/DEV-${offset + i}`),
    })),
  });
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label) => ({
    label,
    points: 4,
    personalPoints: 2,
    issues: 3,
  }));
  const content = await weeklyEmail({
    workspace: 'Northstar',
    period: 'Nov 23 to Nov 29',
    days,
    developer: {
      completed: highlights(10, 2, 'Completed Nov 28', 8),
      workedOn: highlights(20, 0, 'Commented · Nov 28', 7),
      unestimated: highlights(30, null, 'In progress', 63),
      points: 14,
      previousPoints: 9,
      unestimatedCompleted: 1,
      openCount: 159,
      openPoints: 221,
    },
    sprints: [12, 13].map((number) => ({
      name: `Sprint ${number}`,
      number,
      url: link(`/sprints?sprint=${number}&tab=insights&measure=points`),
      actualPace: 8 / 7,
      unestimated: 2,
      days: Array.from({ length: 14 }, (_, i) => ({
        date: `2026-11-${10 + i}`,
        calendarDay: i + 1,
        remaining: i < 9 ? 20 - i : null,
        scope: i < 9 ? 20 : null,
        ideal: 20 * (1 - i / 13),
      })),
    })),
    projectTotal: 148,
    projects: Array.from({ length: 5 }, (_, i) => ({
      title: `Platform project ${i}`,
      status: 'Planned',
      health: 'no_update',
      target: null,
      scope: i === 0 ? 14 : 0,
      done: i === 0 ? 8 : 0,
      overdue: 0,
      weekDone: i === 0 ? 3 : 0,
      weekPoints: i === 0 ? 5 : 0,
      unestimatedOpen: i === 0 ? 1 : 0,
      url: link(`/projects/platform-${i}`),
    })),
    overdue: assignments(10),
    upcoming: assignments(20),
    assigned: assignments(30),
    issuesUrl: link('/my-issues'),
    settingsUrl: link('/settings/notifications#email-subscriptions'),
    projectsUrl: link('/projects'),
  });
  expect(Buffer.byteLength(content.html)).toBeLessThan(100 * 1024);
  const text = content.text.replace(/\s+/g, ' ');
  expect(text).toContain('Orbit by Noveum');
  expect(text).toContain('Sent by Orbit by Noveum, the task manager your workspace uses.');
  expect(text).toContain('Completed points 14 Previous week 9 Week over week Up 5 points');
  expect(text).toContain('2 points per calendar day');
  expect(text).toContain('1 completed issue had no estimate.');
  expect(text).toContain('159 assigned issues · 221 estimated points · 63 unestimated');
  expect(text).toContain('Last week · 3 issues closed · 5 estimated points');
  expect(text).toContain('1 open issue needs an estimate.');
  expect(text).toContain('Completed Nov 28 · Workspace permissions · 2 points');
  expect(text).toContain('Commented · Nov 28 · Workspace permissions · 0 points');
  expect(text).toContain('In progress · Workspace permissions · Unestimated');
  expect(text).toContain('Showing 3 of 8 issues.');
  expect(text).toContain('Showing 3 of 7 issues.');
  expect(text).toContain('Showing 3 of 63 issues.');
  for (const offset of [10, 20, 30]) {
    expect(content.html).toContain(link(`/issue/DEV-${offset + 2}`));
    expect(text).toContain(`Check access for the workspace migration ${offset + 2}`);
    expect(content.html).not.toContain(`DEV-${offset + 3}`);
  }
  expect(content.text).toContain('Updated Nov 30, 2026');
  expect(content.text).toContain('Complete No issues');
  expect(content.text).toMatch(/YOU\s+2\s+2\s+2\s+2\s+2\s+2\s+2/);
  expect(content.text).toContain('View all 148 projects');
  expect(content.text).toContain('ENG-33');
  const sprintImage = content.attachments?.[2];
  if (!sprintImage) throw new Error('Missing second sprint plot');
  expect(content.html).toContain(`cid:${sprintImage.contentId}`);
  expect(content.text).toContain('Actual through Nov 18');
  expect(text).toContain('First observed scope on Nov 10 · 20 pts');
  expect(text).toContain('Completed in scope · 8 pts · 1.1 pts per working day');
  expect(text).toContain('2 issues have no estimate. Sprint Insights counts each as 1 point.');
  expect(content.text).toMatch(/DATE\s+REMAINING\s+IDEAL/);
  const sprint = decode(Buffer.from(sprintImage.content, 'base64'));
  let futureActualPixels = 0;
  for (let x = Math.floor(sprint.width * 0.8); x < sprint.width; x++) {
    for (let y = 0; y < sprint.height; y++) {
      const index = (y * sprint.width + x) * 4;
      if (
        sprint.data[index + 3] === 255 &&
        (sprint.data[index + 2] ?? 0) > (sprint.data[index + 1] ?? 0)
      )
        futureActualPixels++;
    }
  }
  expect(futureActualPixels).toBe(0);
  const image = content.attachments?.[0];
  if (!image) throw new Error('Missing weekly chart');
  expect(content.html).toContain(`cid:${image.contentId}`);
  const png = decode(Buffer.from(image.content, 'base64'));
  const center = (png.width / 2) * 4;
  const solidRows = (series: 'team' | 'personal') =>
    Array.from({ length: png.height }, (_, y) => {
      const pixel = y * png.width * 4 + center;
      const green = png.data[pixel + 1] ?? 0;
      const blue = png.data[pixel + 2] ?? 0;
      return png.data[pixel + 3] === 255 && (series === 'personal' ? green > blue : blue > green)
        ? y
        : -1;
    }).filter((y) => y >= 0);
  const team = solidRows('team');
  const personal = solidRows('personal');
  expect(team.length).toBeGreaterThan(0);
  expect(personal.length).toBeGreaterThan(0);
  expect(Math.max(...team)).toBeLessThan(png.height / 4);
  expect(Math.min(...personal)).toBeGreaterThan(png.height / 4);
  expect(Math.max(...personal)).toBeLessThan((3 * png.height) / 4);
});

it('shows a quiet week and measures changes even when one week has zero points', async () => {
  const empty = { total: 0, rows: [] };
  for (const [points, previousPoints, comparison, rate] of [
    [0, 0, 'Unchanged', '0 points'],
    [0, 1, 'Down 1 point', '0 points'],
    [1, 0, 'Up 1 point', '0.14 points'],
  ] as const) {
    const completed =
      points === 0
        ? empty
        : {
            total: 1,
            rows: [
              {
                identifier: 'ENG-1',
                title: 'Fix the focus order',
                estimate: 1,
                project: null,
                detail: 'Completed Nov 23',
                url: 'https://orbit.example/issue/ENG-1',
              },
            ],
          };
    const content = await weeklyEmail({
      workspace: 'Northstar',
      period: 'Nov 23 to Nov 29',
      days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label, day) => ({
        label,
        points: day === 0 ? points : 0,
        personalPoints: day === 0 ? points : 0,
        issues: day === 0 ? completed.total : 0,
      })),
      developer: {
        completed,
        workedOn: empty,
        unestimated: empty,
        points,
        previousPoints,
        unestimatedCompleted: 0,
        openCount: 0,
        openPoints: 0,
      },
      projectTotal: 0,
      projects: [],
      overdue: empty,
      upcoming: empty,
      assigned: empty,
      issuesUrl: 'https://orbit.example/my-issues',
      settingsUrl: 'https://orbit.example/settings/notifications',
      projectsUrl: 'https://orbit.example/projects',
    });
    const text = content.text.replace(/\s+/g, ' ');
    expect(text).toContain(`Week over week ${comparison}`);
    expect(text).toContain(`${rate} per calendar day across all 7 days`);
    expect(text).toContain('0 assigned issues · 0 estimated points · 0 unestimated');
    if (points === 0) expect(text).toContain('No completions credited to you last week.');
    else expect(text).toContain('Completed Nov 23 · 1 point');
  }
});
