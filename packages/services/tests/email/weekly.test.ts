import { expect, it } from 'bun:test';
import { decode } from 'fast-png';
import { weeklyEmail } from '../../src/email/index.ts';
import { emailIssue } from '../../src/email/issue-summary.tsx';

it('keeps a full report readable with and without the chart attachment', async () => {
  const base = 'https://orbit.example';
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
        `${base}/issue/${identifier}`,
        'America/Los_Angeles',
      );
    }),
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
    sprints: [12, 13].map((number) => ({
      name: `Sprint ${number}`,
      number,
      url: `${base}/sprints?sprint=${number}&tab=insights&measure=points`,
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
      scope: 0,
      done: 0,
      overdue: 0,
      url: `${base}/projects/platform-${i}`,
    })),
    overdue: assignments(10),
    upcoming: assignments(20),
    assigned: assignments(30),
    issuesUrl: `${base}/my-issues`,
    settingsUrl: `${base}/settings/notifications`,
    projectsUrl: `${base}/projects`,
  });
  expect(Buffer.byteLength(content.html)).toBeLessThan(100 * 1024);
  expect(content.text).toContain('Updated Nov 30, 2026');
  expect(content.text).toContain('Complete No issues');
  expect(content.text).toMatch(/YOU\s+2\s+2\s+2\s+2\s+2\s+2\s+2/);
  expect(content.text).toContain('View all 148 projects');
  expect(content.text).toContain('ENG-33');
  const sprintImage = content.attachments?.[2];
  if (!sprintImage) throw new Error('Missing second sprint plot');
  expect(content.html).toContain(`cid:${sprintImage.contentId}`);
  expect(content.text).toContain('Actual through Nov 18');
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
