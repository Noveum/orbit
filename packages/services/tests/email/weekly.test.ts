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
