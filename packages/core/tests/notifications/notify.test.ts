import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { and, db, eq, schema } from '@orbit/db';
import type { NotificationEvent } from '@orbit/services/notifications';
import { randomUUIDv7 } from '@orbit/shared/utils';
import {
  deliverPendingNotificationEmails,
  deliverPendingSlackChannels,
  deliverPendingSlackDms,
  notifyRecipients,
} from '../../src/notifications/notify.ts';
import { addMember, createWorkspace, resetDatabase } from '../../src/test-support.ts';
import {
  bulkUpdateIssues,
  createIssue,
  moveIssue,
  updateIssue,
} from '../../src/work/issue-service.ts';
import { createProject, postProjectUpdate, updateProject } from '../../src/work/project-service.ts';

const previous = {
  APP_URL: process.env['APP_URL'],
  NEXT_PUBLIC_APP_URL: process.env['NEXT_PUBLIC_APP_URL'],
  SLACK_ENABLED: process.env['SLACK_ENABLED'],
  EMAIL_FROM: process.env['EMAIL_FROM'],
  BETTER_AUTH_SECRET: process.env['BETTER_AUTH_SECRET'],
};

beforeEach(async () => {
  await resetDatabase();
  process.env['APP_URL'] = 'https://orbit.example';
  delete process.env['NEXT_PUBLIC_APP_URL'];
  process.env['SLACK_ENABLED'] = 'true';
  process.env['EMAIL_FROM'] = 'Orbit <updates@example.com>';
  process.env['BETTER_AUTH_SECRET'] = 'provider-wrapper-test-secret';
});
afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function seed() {
  const organizationId = randomUUIDv7();
  const userId = randomUUIDv7();
  const projectId = randomUUIDv7();
  const integrationId = randomUUIDv7();
  await db
    .insert(schema.organization)
    .values({ id: organizationId, name: 'Provider workspace', slug: organizationId });
  await db.insert(schema.user).values({
    id: userId,
    name: 'Recipient',
    handle: userId,
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  await db
    .insert(schema.member)
    .values({ id: randomUUIDv7(), organizationId, userId, role: 'member' });
  await db.insert(schema.notificationSetting).values({ userId, quietHoursEnabled: false });
  await db
    .insert(schema.project)
    .values({ id: projectId, organizationId, name: 'Project', slug: projectId });
  await db.insert(schema.integration).values({
    id: integrationId,
    organizationId,
    provider: 'slack',
    externalId: 'default',
    connectedById: userId,
    credentials: { botToken: 'test-token' },
    config: {
      slackTeamId: `T-${organizationId}`,
      slackAppId: 'A-test',
      credentialGeneration: 0,
      scopes: ['chat:write', 'im:write'],
    },
  });
  await db.insert(schema.slackUserMapping).values({
    id: randomUUIDv7(),
    integrationId,
    organizationId,
    userId,
    slackUserId: 'U-test',
    slackChannelId: 'D-test',
  });
  await db.insert(schema.slackChannelSync).values({
    id: randomUUIDv7(),
    integrationId,
    organizationId,
    channelId: 'C-test',
    channelName: 'updates',
    events: [],
  });
  const event: NotificationEvent = {
    organizationId,
    userIds: [userId],
    type: 'mention',
    reason: 'mentioned',
    entityType: 'project',
    entityId: projectId,
    title: 'Review requested',
    body: 'Please review the project.',
    url: '/inbox',
    actor: { type: 'system', id: 'orbit', name: 'Orbit' },
  };
  return { organizationId, event };
}

describe('global notification provider routing', () => {
  it('emails issue priority and assignment changes only to the affected people', async () => {
    const workspace = await createWorkspace();
    const first = await addMember(workspace, 'member', { name: 'First Assignee' });
    const second = await addMember(workspace, 'member', { name: 'Next Assignee' });
    const { issue } = await createIssue(first.principal, {
      teamId: workspace.teamId,
      title: 'Keep keyboard focus',
      priority: 3,
    });
    await db
      .insert(schema.notificationSetting)
      .values([first, second].map(({ user }) => ({ userId: user.id, quietHoursEnabled: false })));
    await bulkUpdateIssues(workspace.admin, { issueIds: [issue.id], patch: { priority: 1 } });
    await moveIssue(workspace.admin, issue.id, { assigneeId: second.user.id, priority: 2 });
    await updateIssue(second.principal, issue.id, { priority: 3 });
    await updateIssue(second.principal, issue.id, { assigneeId: null });
    await updateIssue(workspace.admin, issue.id, { priority: 4 });
    const messages: { to: string; subject: string; html: string }[] = [];
    const fetch = ((_input: URL | RequestInfo, init?: RequestInit) => {
      messages.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json({ id: randomUUIDv7() }));
    }) as typeof globalThis.fetch;
    expect(await deliverPendingNotificationEmails(db, 100, fetch)).toBe(3);
    expect(
      messages
        .filter((message) => message.to === first.user.email)
        .map((message) => message.subject)
        .sort(),
    ).toEqual(
      [
        `${issue.identifier} priority changed from Medium to Urgent`,
        `You are no longer assigned to ${issue.identifier}`,
      ].sort(),
    );
    expect(
      messages
        .filter((message) => message.to === second.user.email)
        .map((message) => message.subject),
    ).toEqual([`Assigned you ${issue.identifier}`]);
    for (const message of messages) expect(message.html).toContain('Keep keyboard focus');
  });

  it('emails project updates only to a different lead with current access', async () => {
    const workspace = await createWorkspace();
    const lead = await addMember(workspace, 'member', { name: 'Project Lead' });
    const outside = await addMember(workspace, 'member', { name: 'Other Team', teamIds: [] });
    const { project } = await createProject(workspace.admin, {
      name: 'Keyboard navigation',
      leadId: lead.user.id,
      teamIds: [workspace.teamId],
    });
    await db
      .insert(schema.notificationSetting)
      .values({ userId: lead.user.id, quietHoursEnabled: false });
    await postProjectUpdate(workspace.admin, project.id, {
      health: 'at_risk',
      body: 'Waiting on focus tests.',
    });
    await updateProject(workspace.admin, project.id, { leadId: outside.user.id });
    await postProjectUpdate(workspace.admin, project.id, {
      health: 'on_track',
      body: 'Private follow-up.',
    });
    await updateProject(workspace.admin, project.id, { leadId: workspace.admin.userId });
    await postProjectUpdate(workspace.admin, project.id, {
      health: 'on_track',
      body: 'Own update.',
    });
    const messages: { to: string; subject: string; text: string; html: string }[] = [];
    const fetch = ((_input: URL | RequestInfo, init?: RequestInit) => {
      messages.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json({ id: randomUUIDv7() }));
    }) as typeof globalThis.fetch;
    expect(await deliverPendingNotificationEmails(db, 100, fetch)).toBe(1);
    expect(messages[0]).toMatchObject({
      to: lead.user.email,
      subject: 'Keyboard navigation: at risk',
    });
    for (const content of [messages[0]?.html, messages[0]?.text]) {
      expect(content).toContain('Waiting on focus tests.');
      expect(content).toContain(
        `/open/${workspace.organizationId}?next=%2Fprojects%2F${project.slug}%2Factivity`,
      );
    }
    const rows = await db
      .select({ userId: schema.notification.userId })
      .from(schema.notification)
      .where(eq(schema.notification.entityId, project.id));
    expect(rows).toEqual([{ userId: lead.user.id }]);
  });

  it('caps email across workspaces, preserves room for comments and honors status opt-in', async () => {
    const first = await seed();
    const second = await seed();
    const userId = first.event.userIds[0];
    if (!userId) throw new Error('Missing recipient');
    await db.insert(schema.member).values({
      id: randomUUIDv7(),
      userId,
      organizationId: second.organizationId,
      role: 'member',
    });
    let now = new Date(Date.now() + 60_000);
    const messages: string[] = [];
    const fetch = ((_input: URL | RequestInfo, init?: RequestInit) => {
      messages.push(JSON.parse(String(init?.body)).to);
      return Promise.resolve(Response.json({ id: randomUUIDv7() }));
    }) as typeof globalThis.fetch;
    const flush = () => deliverPendingNotificationEmails(db, 100, fetch, { now: () => now });
    async function queue(
      event: NotificationEvent,
      type: 'issue_status_changed' | 'comment_created',
      recipient = userId,
    ) {
      if (!recipient) throw new Error('Missing recipient');
      await notifyRecipients(db, [
        {
          ...event,
          type,
          userIds: [recipient],
          source: {
            sourceEventKey: randomUUIDv7(),
            subjectType: 'project',
            subjectKey: `orbit-project:${event.entityId}:activity`,
            occurredAt: now,
            payload: { subjectId: event.entityId },
          },
        },
      ]);
    }
    await queue(first.event, 'issue_status_changed');
    expect(await flush()).toBe(0);
    const preference = {
      id: randomUUIDv7(),
      userId,
      channel: 'email',
      type: 'issue_status_changed',
      enabled: true,
    };
    await db.insert(schema.notificationPreference).values(preference);
    await queue(first.event, 'issue_status_changed');
    await db
      .delete(schema.notificationPreference)
      .where(eq(schema.notificationPreference.id, preference.id));
    expect(await flush()).toBe(0);
    await db.insert(schema.notificationPreference).values(preference);
    for (let i = 0; i < 5; i++)
      await queue(i % 2 ? first.event : second.event, 'issue_status_changed');
    await Promise.all([flush(), flush()]);
    expect(messages).toHaveLength(3);
    for (let i = 0; i < 4; i++) await queue(i % 2 ? first.event : second.event, 'comment_created');
    await queue(second.event, 'comment_created', second.event.userIds[0]);
    await Promise.all([flush(), flush()]);
    expect(messages.filter((to) => to === `${userId}@example.com`)).toHaveLength(5);
    expect(messages).toHaveLength(6);
    const notifications = await db
      .select()
      .from(schema.notification)
      .where(eq(schema.notification.userId, userId));
    expect(notifications).toHaveLength(11);
    const suppressed = await db
      .select()
      .from(schema.notificationDelivery)
      .where(
        and(
          eq(schema.notificationDelivery.userId, userId),
          eq(schema.notificationDelivery.lastError, 'notification_email_limit'),
        ),
      );
    expect(suppressed).toHaveLength(4);
    expect(suppressed.every((row) => row.status === 'skipped')).toBe(true);
    now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    await queue(first.event, 'comment_created');
    expect(await flush()).toBe(1);
    expect(messages).toHaveLength(7);
  });

  it('persists shared-channel work even when an update has no personal recipients', async () => {
    const fixture = await seed();
    await notifyRecipients(db, [{ ...fixture.event, userIds: [] }]);
    const rows = await db
      .select()
      .from(schema.notificationDelivery)
      .where(eq(schema.notificationDelivery.organizationId, fixture.organizationId));
    expect(rows.map((row) => row.channel)).toEqual(['slack']);
    expect(rows[0]?.notificationId).toBeNull();
  });
  it('queues personal notifications across every eligible workspace', async () => {
    const first = await seed();
    const second = await seed();
    await notifyRecipients(db, [first.event, second.event]);
    const rows = await db
      .select()
      .from(schema.notificationDelivery)
      .where(eq(schema.notificationDelivery.channel, 'slack_dm'));
    expect(rows.map((row) => row.organizationId).sort()).toEqual(
      [first.organizationId, second.organizationId].sort(),
    );
  });

  it('keeps Slack disabled globally while retaining durable notification email', async () => {
    const fixture = await seed();
    process.env['SLACK_ENABLED'] = 'false';
    await notifyRecipients(db, [fixture.event]);
    const rows = await db.select().from(schema.notificationDelivery);
    expect(rows.map((row) => row.channel)).toEqual(['email']);
  });

  for (const [channel, deliver] of [
    ['slack_dm', deliverPendingSlackDms],
    ['slack', deliverPendingSlackChannels],
    ['email', deliverPendingNotificationEmails],
  ] as const) {
    it(`routes ${channel} through the shared durable worker without sending another provider`, async () => {
      const fixture = await seed();
      await notifyRecipients(db, [fixture.event]);
      const urls: string[] = [];
      const fetch = ((input: URL | RequestInfo) => {
        urls.push(String(input));
        return Promise.resolve(
          channel === 'email'
            ? Response.json({ id: 'email-confirmed' })
            : Response.json({
                ok: true,
                channel: channel === 'slack' ? 'C-test' : 'D-test',
                ts: '1.000',
              }),
        );
      }) as unknown as typeof globalThis.fetch;
      expect(await deliver(db, 100, fetch)).toBe(1);
      expect(urls).toEqual([
        channel === 'email'
          ? 'https://api.resend.com/emails'
          : 'https://slack.com/api/chat.postMessage',
      ]);
      const rows = await db
        .select()
        .from(schema.notificationDelivery)
        .where(
          and(
            eq(schema.notificationDelivery.organizationId, fixture.organizationId),
            eq(schema.notificationDelivery.status, 'delivered'),
          ),
        );
      expect(rows.map((row) => row.channel)).toEqual([channel]);
    });
  }
});
