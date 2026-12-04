import { beforeEach, expect, it } from 'bun:test';
import { db, eq, schema } from '@orbit/db';
import type { EmailMessage, EmailTransport } from '@orbit/services/email';
import { deliverWeeklyReports } from '../../src/notifications/weekly-delivery.ts';
import { createTeam } from '../../src/org/team-service.ts';
import { addMember, createWorkspace, resetDatabase, stateNamed } from '../../src/test-support.ts';
import { createIssue } from '../../src/work/issue-service.ts';
import { createProject } from '../../src/work/project-service.ts';

beforeEach(resetDatabase);

it('delivers one scoped Monday report with local-day burn, projects and distinct assignment lists', async () => {
  const workspace = await createWorkspace();
  const recipient = await addMember(workspace, 'guest');
  await db
    .update(schema.user)
    .set({ timezone: 'Asia/Kolkata' })
    .where(eq(schema.user.id, recipient.user.id));
  await db
    .insert(schema.notificationSetting)
    .values({ userId: workspace.admin.userId, digestEnabled: false });
  const { project } = await createProject(workspace.admin, {
    name: 'Launch',
    teamIds: [workspace.teamId],
  });
  for (let i = 1; i <= 8; i++) {
    await createProject(workspace.admin, {
      name: `Visible project ${i}`,
      health: i === 8 ? 'off_track' : 'on_track',
      teamIds: [workspace.teamId],
    });
  }
  const { team } = await createTeam(workspace.admin, { name: 'Private', key: 'PVT' });
  const hidden = await createProject(workspace.admin, {
    name: 'Restricted project',
    teamIds: [team.id],
  });
  await createIssue(workspace.admin, { teamId: team.id, title: 'Restricted task' });
  for (const [title, dueDate] of [
    ['Late handoff', '2026-11-29'],
    ['Monday review', '2026-11-30'],
    ['Write release notes', null],
  ] as const) {
    const assigned = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      projectId: project.id,
      title,
      description: 'Verify **rollback** before release.',
      estimate: 3,
      priority: 2,
      dueDate,
      assigneeId: recipient.user.id,
    });
    if (!dueDate)
      await db
        .update(schema.issue)
        .set({ projectId: hidden.project.id, estimate: 0 })
        .where(eq(schema.issue.id, assigned.issue.id));
  }
  const { issue } = await createIssue(workspace.admin, {
    teamId: workspace.teamId,
    title: 'Completed item',
    projectId: project.id,
  });
  await db
    .update(schema.issue)
    .set({
      estimate: 5,
      assigneeId: recipient.user.id,
      stateId: stateNamed(workspace, 'Done').id,
      completedAt: new Date('2026-11-22T21:00:00Z'),
    })
    .where(eq(schema.issue.id, issue.id));
  const teammateIssue = await createIssue(workspace.admin, {
    teamId: workspace.teamId,
    title: 'Teammate completion',
  });
  await db
    .update(schema.issue)
    .set({
      estimate: 3,
      assigneeId: workspace.admin.userId,
      stateId: stateNamed(workspace, 'Done').id,
      completedAt: new Date('2026-11-24T12:00:00Z'),
    })
    .where(eq(schema.issue.id, teammateIssue.issue.id));
  const sent: EmailMessage[] = [];
  const transport: EmailTransport = {
    send: (message) => {
      sent.push(message);
      return Promise.resolve({ providerId: 'receipt' });
    },
  };
  expect(await deliverWeeklyReports(new Date('2026-11-30T03:00:00Z'), transport)).toEqual({
    delivered: 0,
    failed: 0,
  });
  const at = new Date('2026-11-30T04:00:00Z');
  await Promise.all([deliverWeeklyReports(at, transport), deliverWeeklyReports(at, transport)]);
  expect(sent).toHaveLength(1);
  const [message] = sent;
  expect(message?.to).toBe(recipient.user.email);
  expect(message?.text).toContain('Team points 8');
  expect(message?.text).toContain('Your points 5');
  expect(message?.text).toContain('Issues done 2');
  expect(message?.text).toMatch(/TEAM\s+5\s+3\s+0\s+0\s+0\s+0\s+0/);
  expect(message?.text).toMatch(/YOU\s+5\s+0\s+0\s+0\s+0\s+0\s+0/);
  expect(message?.text).toMatch(/ISSUES\s+1\s+1\s+0\s+0\s+0\s+0\s+0/);
  expect(message?.text).toMatch(/Complete 33%\s+Issues done 1 of 3\s+Overdue 1/);
  expect(message?.text).toContain('Late handoff');
  expect(message?.text).toContain('Monday review');
  expect(message?.text).toContain('Write release notes');
  expect(message?.html).toContain('Your overdue issues (1)');
  expect(message?.html).toContain('Due this week (1)');
  expect(message?.html).toContain('Your other assignments (1)');
  expect(message?.html).toContain('Team projects (9)');
  expect(message?.text).toContain('Showing 5 of 9');
  expect(message?.text).toContain('Visible project 8');
  expect(message?.text).not.toContain('Visible project 7');
  expect(message?.text).toContain('Verify rollback before release.');
  expect(message?.text).toMatch(/Priority High\s+Estimate 3 points/);
  expect(message?.text).toMatch(/Priority High\s+Estimate 0 points/);
  expect(message?.text).toContain('Launch · Backlog');
  expect(message?.html).toContain(`/open/${workspace.admin.organizationId}?next=%2Fissue%2F`);
  expect(message?.attachments?.[0]?.content.slice(0, 8)).toBe('iVBORw0K');
  expect(message?.html).toContain(`cid:${message?.attachments?.[0]?.contentId}`);
  expect(message?.html).not.toContain('Restricted');
  expect(await deliverWeeklyReports(at, transport)).toEqual({ delivered: 0, failed: 0 });
});

it('defers to quiet hours, retries a failed send and skips unverified addresses', async () => {
  const workspace = await createWorkspace();
  const unverified = await addMember(workspace, 'member');
  await db
    .update(schema.user)
    .set({ emailVerified: false })
    .where(eq(schema.user.id, unverified.user.id));
  await db
    .insert(schema.notificationSetting)
    .values({ userId: workspace.admin.userId, quietHoursStart: '08:00', quietHoursEnd: '10:00' });
  const keys: string[] = [];
  const transport: EmailTransport = {
    send: (message) => {
      keys.push(message.idempotencyKey);
      if (keys.length === 1) throw new Error('Temporary failure');
      return Promise.resolve({ providerId: 'receipt' });
    },
  };
  expect(await deliverWeeklyReports(new Date('2026-11-30T09:30Z'), transport)).toEqual({
    delivered: 0,
    failed: 0,
  });
  expect(await deliverWeeklyReports(new Date('2026-11-30T10:00Z'), transport)).toEqual({
    delivered: 0,
    failed: 1,
  });
  await db
    .update(schema.emailDelivery)
    .set({ createdAt: new Date('2026-11-30T10:00Z') })
    .where(eq(schema.emailDelivery.template, 'weekly-report'));
  expect(await deliverWeeklyReports(new Date('2026-11-30T10:15Z'), transport)).toEqual({
    delivered: 1,
    failed: 0,
  });
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  const slots = await db.select().from(schema.notificationEmailReservation);
  expect(slots.map((row) => row.deliveryKey)).toEqual([keys[0] ?? '']);
});

it('holds a weekly report until routine email capacity returns', async () => {
  const workspace = await createWorkspace();
  const monday = new Date('2026-11-30T10:00:00Z');
  await db.insert(schema.notificationEmailReservation).values(
    [0, 1, 2].map((i) => ({
      userId: workspace.admin.userId,
      deliveryKey: `notification/${i}`,
      reservedAt: monday,
    })),
  );
  const transport: EmailTransport = { send: async () => ({ providerId: 'test' }) };
  expect((await deliverWeeklyReports(monday, transport)).delivered).toBe(0);
  expect((await deliverWeeklyReports(new Date('2026-12-01T10:00:00Z'), transport)).delivered).toBe(
    1,
  );
});
