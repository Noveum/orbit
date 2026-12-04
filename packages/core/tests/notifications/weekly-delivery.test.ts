import { beforeEach, expect, it } from 'bun:test';
import { db, eq, schema } from '@orbit/db';
import {
  claimEmail,
  type EmailMessage,
  type EmailTransport,
  sendClaimedEmail,
} from '@orbit/services/email';
import { internal } from '@orbit/shared';
import { type IssueFixture, insertIssue } from '../../src/analytics/test-fixtures.ts';
import { deliverWeeklyReports } from '../../src/notifications/weekly-delivery.ts';
import { buildWeeklyReport } from '../../src/notifications/weekly-report.ts';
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

it('takes over an abandoned claim once, and fences a worker that resumes late', async () => {
  const workspace = await createWorkspace();
  const [member] = await db
    .select()
    .from(schema.member)
    .where(eq(schema.member.userId, workspace.admin.userId));
  if (!member) throw new Error('Missing member');
  const at = new Date('2026-12-01T17:59:00Z');
  const key = `weekly:${member.id}:2026-11-30`;
  const abandoned = await claimEmail(
    db,
    {
      to: workspace.adminUser.email,
      subject: 'Original claim',
      html: '<p>Original</p>',
      text: 'Original',
      template: 'weekly-report',
      idempotencyKey: key,
    },
    at,
  );
  if (!abandoned) throw new Error('Missing claim');
  const messages: EmailMessage[] = [];
  const transport: EmailTransport = {
    send: (message) => {
      messages.push(message);
      return Promise.resolve({ providerId: 'recovered' });
    },
  };
  expect((await deliverWeeklyReports(new Date('2026-12-01T18:00Z'), transport)).delivered).toBe(0);
  const next = new Date('2026-12-03T09:01Z');
  await Promise.all([deliverWeeklyReports(next, transport), deliverWeeklyReports(next, transport)]);
  await sendClaimedEmail(db, abandoned, transport, next);
  expect(messages.map((row) => row.idempotencyKey)).toEqual([key]);
  const [record] = await db
    .select()
    .from(schema.emailDelivery)
    .where(eq(schema.emailDelivery.idempotencyKey, key));
  expect(record?.providerId).toBe('recovered');
  expect(record?.status).toBe('sent');
});

it('recovers an accepted report after the acknowledgment is lost without a second provider send', async () => {
  await createWorkspace();
  const at = new Date('2026-11-30T10:00Z');
  const accepted = new Map<string, string>();
  const entered = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  let attempts = 0;
  const transport: EmailTransport = {
    send: async (message) => {
      attempts++;
      const original = accepted.get(message.idempotencyKey);
      if (original) {
        expect(JSON.stringify(message)).toBe(original);
        return { providerId: 'same-receipt' };
      }
      accepted.set(message.idempotencyKey, JSON.stringify(message));
      entered.resolve();
      await lost.promise;
      throw new Error('Lost acknowledgment');
    },
  };
  const first = deliverWeeklyReports(at, transport);
  try {
    await entered.promise;
    expect((await deliverWeeklyReports(new Date('2026-11-30T10:04Z'), transport)).delivered).toBe(
      0,
    );
    const results = await Promise.all([
      deliverWeeklyReports(new Date('2026-11-30T10:06Z'), transport),
      deliverWeeklyReports(new Date('2026-11-30T10:06Z'), transport),
    ]);
    expect(results.reduce((total, row) => total + row.delivered, 0)).toBe(1);
  } finally {
    lost.resolve();
    await first;
  }
  expect(attempts).toBe(2);
  expect(accepted.size).toBe(1);
  const [record] = await db.select().from(schema.emailDelivery);
  expect(record?.status).toBe('sent');
  expect(record?.providerId).toBe('same-receipt');
  expect(await db.select().from(schema.notificationEmailReservation)).toHaveLength(1);
});

it('includes the active sprint series and filters restricted work', async () => {
  const workspace = await createWorkspace();
  const person = await addMember(workspace, 'member', { teamIds: [workspace.teamId] });
  await db
    .insert(schema.notificationSetting)
    .values({ userId: workspace.admin.userId, digestEnabled: false });
  const { team, states } = await createTeam(workspace.admin, { name: 'Hidden', key: 'HID' });
  const hiddenState = states.find((state) => state.name === 'In Progress');
  if (!hiddenState) throw new Error('Missing private team state');
  const startsAt = new Date('2026-11-24T00:00Z');
  const endsAt = new Date('2026-12-07T00:00Z');
  const [sprint] = await db
    .insert(schema.cycle)
    .values([
      {
        id: crypto.randomUUID(),
        organizationId: workspace.organizationId,
        teamId: workspace.teamId,
        number: 80,
        name: 'Launch sprint',
        startsAt,
        endsAt,
      },
      {
        id: crypto.randomUUID(),
        organizationId: workspace.organizationId,
        teamId: team.id,
        number: 81,
        name: 'Restricted sprint',
        startsAt,
        endsAt,
      },
    ])
    .returning();
  if (!sprint) throw new Error('Missing sprint');
  for (const [teamId, estimate] of [
    [workspace.teamId, 8],
    [team.id, 100],
  ] as const) {
    const result = await createIssue(workspace.admin, { teamId, title: 'Scoped work', estimate });
    await db
      .update(schema.issue)
      .set({
        cycleId: sprint.id,
        createdAt: startsAt,
        stateId:
          teamId === workspace.teamId ? stateNamed(workspace, 'In Progress').id : hiddenState.id,
      })
      .where(eq(schema.issue.id, result.issue.id));
  }
  const messages: EmailMessage[] = [];
  await deliverWeeklyReports(new Date('2026-11-30T10:00Z'), {
    send: (message) => {
      messages.push(message);
      return Promise.resolve({ providerId: 'ok' });
    },
  });
  const mail = messages.find((message) => message.to === person.user.email);
  expect(mail?.html).toContain('Launch sprint');
  expect(mail?.html).not.toContain('Restricted sprint');
  expect(mail?.text).toContain('Remaining 8');
  expect(mail?.attachments?.map((file) => file.contentId)).toEqual([
    'weekly-burn@orbit',
    'sprint-80@orbit',
  ]);
  expect(mail?.html).toContain('sprint%3D80%26tab%3Dinsights%26measure%3Dpoints');
});

it('stops replay before provider deduplication expires and respects a later unsubscribe', async () => {
  const workspace = await createWorkspace();
  let attempts = 0;
  const transport: EmailTransport = {
    send: () => {
      attempts++;
      throw new Error('Unknown provider outcome');
    },
  };
  await deliverWeeklyReports(new Date('2026-11-30T10:00Z'), transport);
  await db
    .insert(schema.notificationSetting)
    .values({ userId: workspace.admin.userId, digestEnabled: false });
  await deliverWeeklyReports(new Date('2026-11-30T11:00Z'), transport);
  expect(attempts).toBe(1);
  await db
    .update(schema.notificationSetting)
    .set({ digestEnabled: true })
    .where(eq(schema.notificationSetting.userId, workspace.admin.userId));
  await deliverWeeklyReports(new Date('2026-12-01T10:01Z'), transport);
  expect(attempts).toBe(1);
});

it('stops a payload conflict from starting another weekly send', async () => {
  await createWorkspace();
  let attempts = 0;
  const transport: EmailTransport = {
    send: () => {
      attempts++;
      throw internal('Key was used for another payload', { name: 'invalid_idempotent_request' });
    },
  };
  await deliverWeeklyReports(new Date('2026-11-30T10:00Z'), transport);
  await deliverWeeklyReports(new Date('2026-11-30T10:15Z'), transport);
  const [record] = await db.select().from(schema.emailDelivery);
  expect(record?.status).toBe('ambiguous');
  expect(attempts).toBe(1);
});

it('counts credited completions, other contributions and current estimates in the recipient’s local week', async () => {
  const workspace = await createWorkspace();
  const { principal, user } = await addMember(workspace, 'guest');
  const { organizationId } = workspace;
  const { project } = await createProject(workspace.admin, {
    name: 'Release',
    teamIds: [workspace.teamId],
  });
  const { team } = await createTeam(workspace.admin, { name: 'Private', key: 'HID' });
  const privateIssue = await createIssue(workspace.admin, {
    teamId: team.id,
    title: 'Restricted work',
  });
  const add = (number: number, values: Partial<IssueFixture> = {}) =>
    insertIssue(workspace, {
      number,
      state: 'Backlog',
      projectId: project.id,
      assigneeId: user.id,
      ...values,
    });
  const done = (number: number, at: string, estimate: number | null, assigneeId = user.id) =>
    add(number, { state: 'Done', completedAt: new Date(at), estimate, assigneeId });
  const start = '2026-11-22T18:30:00Z';
  const end = '2026-11-29T18:30:00Z';
  const estimatedLater = await done(1, start, 5);
  const zeroAtCompletion = await done(2, '2026-11-23T20:00Z', null);
  const reassigned = await done(3, '2026-11-24T20:00Z', 3, workspace.admin.userId);
  const completed = await done(4, '2026-11-29T18:29:59Z', 8);
  const previous = await done(5, '2026-11-22T18:29:59Z', 13);
  await done(6, end, 13);
  const teammate = await done(7, '2026-11-28T12:00Z', 4, workspace.admin.userId);
  const changed = await add(10);
  const created = await add(11);
  const commented = await add(12);
  const untouched = await add(13);
  await add(14, { estimate: 0 });
  await add(15, { estimate: 8 });
  const activity = (issueId: string, field: string, date: string) => ({
    id: crypto.randomUUID(),
    organizationId,
    issueId,
    actorId: user.id,
    actorName: user.name,
    field,
    createdAt: new Date(date),
  });
  await db.insert(schema.issueActivity).values([
    {
      ...activity(reassigned, 'assigneeId', end),
      fromValue: { id: user.id },
      toValue: { id: workspace.admin.userId },
    },
    { ...activity(estimatedLater, 'estimate', end), fromValue: null, toValue: 5 },
    { ...activity(zeroAtCompletion, 'estimate', end), fromValue: 0, toValue: null },
    { ...activity(completed, 'estimate', '2026-11-29T18:29:59Z'), fromValue: null, toValue: 5 },
    { ...activity(completed, 'estimate', end), fromValue: 5, toValue: 3 },
    { ...activity(completed, 'estimate', '2026-11-30T00:00Z'), fromValue: 3, toValue: 8 },
    { ...activity(previous, 'estimate', end), fromValue: '2', toValue: 13 },
    { ...activity(teammate, 'estimate', end), fromValue: { unknown: true }, toValue: 4 },
    activity(changed, 'estimate', '2026-11-28T20:00Z'),
    activity(created, 'created', '2026-11-25T20:00Z'),
    activity(untouched, 'subscribed', '2026-11-29T13:00Z'),
    { ...activity(untouched, 'description', '2026-11-29T13:00Z'), actorType: 'agent' },
    activity(untouched, 'description', end),
  ]);
  const comment = (issueId: string, date: string) => ({
    id: crypto.randomUUID(),
    organizationId,
    issueId,
    authorId: user.id,
    body: 'Release checks',
    createdAt: new Date(date),
  });
  await db
    .insert(schema.comment)
    .values([
      comment(changed, start),
      comment(teammate, '2026-11-29T18:29:59Z'),
      comment(commented, start),
      comment(completed, '2026-11-29T15:00Z'),
      comment(privateIssue.issue.id, '2026-11-29T17:00Z'),
      { ...comment(untouched, '2026-11-24T22:00Z'), deletedAt: new Date(end) },
      { ...comment(untouched, '2026-11-24T22:00Z'), authorId: workspace.admin.userId },
    ]);
  const report = await buildWeeklyReport(
    db,
    principal,
    'Nova',
    { monday: '2026-11-30', today: '2026-11-30', timezone: 'Asia/Kolkata' },
    'https://orbit.example',
    new Date('2026-11-30T04:00Z'),
  );
  const { developer } = report;
  expect(developer).toMatchObject({
    completed: { total: 4 },
    workedOn: { total: 4 },
    unestimated: { total: 4 },
    points: 8,
    previousPoints: 2,
    unestimatedCompleted: 1,
    openCount: 6,
    openPoints: 8,
  });
  expect(developer.completed.rows.map((row) => [row.identifier, row.estimate, row.detail])).toEqual(
    [
      ['NOV-4', 5, 'Completed Nov 29'],
      ['NOV-3', 3, 'Completed Nov 25'],
      ['NOV-2', 0, 'Completed Nov 24'],
    ],
  );
  expect(developer.workedOn.rows.map((row) => [row.identifier, row.detail])).toEqual([
    ['NOV-7', 'Commented · Nov 29'],
    ['NOV-10', 'Changed the estimate · Nov 29'],
    ['NOV-11', 'Created · Nov 26'],
  ]);
  expect(developer.unestimated.rows.map((row) => [row.identifier, row.detail])).toEqual([
    ['NOV-10', 'Backlog'],
    ['NOV-11', 'Backlog'],
    ['NOV-12', 'Backlog'],
  ]);
  expect(developer.workedOn.rows[0]).toMatchObject({
    project: 'Release',
    title: 'Issue 7',
    url: expect.stringContaining(`/open/${organizationId}?next=%2Fissue%2FNOV-7`),
  });
  expect(report.projects.find((row) => row.title === 'Release')).toMatchObject({
    weekDone: 5,
    weekPoints: 12,
    unestimatedOpen: 4,
  });
  await db.update(schema.user).set({ timezone: 'Asia/Kolkata' }).where(eq(schema.user.id, user.id));
  await db
    .insert(schema.notificationSetting)
    .values({ userId: workspace.admin.userId, digestEnabled: false });
  const messages: EmailMessage[] = [];
  expect(
    await deliverWeeklyReports(new Date('2026-11-30T04:00Z'), {
      send: (mail) => {
        messages.push(mail);
        return Promise.resolve({ providerId: 'developer-week' });
      },
    }),
  ).toEqual({ delivered: 1, failed: 0 });
  const [mail] = messages;
  expect(mail?.to).toBe(user.email);
  expect(mail?.text).toContain('OTHER ISSUES YOU WORKED ON (4)');
  expect(mail?.html).toContain('Changed the estimate · Nov 29 · Release · Unestimated');
  expect(mail?.text).toContain('Changed the estimate · Nov 29 · Release · Unestimated');
  expect(mail?.text).toContain('Last week · 5 issues closed · 12 estimated points');
  expect(mail?.text).toContain('Completed Nov 29 · Release · 5 points');
  expect(mail?.text).toContain('1 completed issue had no estimate');
  expect(mail?.text).toMatch(/Team points 12\s+Your points 8/);
  expect(mail?.text).toContain('6 assigned issues · 8 estimated points · 4 unestimated');
  expect(mail?.text).not.toContain('Restricted work');
});
