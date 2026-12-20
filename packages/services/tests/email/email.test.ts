import { describe, expect, it } from 'bun:test';
import { emailDelivery } from '@orbit/db/schema';
import { DomainError } from '@orbit/shared';
import { randomUUIDv7 } from '@orbit/shared/utils';
import { eq } from 'drizzle-orm';
import {
  commentEmail,
  createEmailTransport,
  digestEmail,
  type EmailMessage,
  type EmailSendResult,
  type EmailTransport,
  inviteAcceptedEmail,
  inviteEmail,
  issueAssignedEmail,
  mentionEmail,
  notificationEmail,
  ResendTransport,
  resetPasswordEmail,
  sendEmail,
  signInCodeEmail,
} from '../../src/email/index.ts';
import { senderLine } from '../../src/email/layout.tsx';
import { withRollback } from '../../src/test-database.ts';

class RecordingTransport implements EmailTransport {
  readonly sent: EmailMessage[] = [];
  constructor(private readonly failure: Error | null = null) {}
  send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.failure !== null) return Promise.reject(this.failure);
    this.sent.push(message);
    return Promise.resolve({ providerId: `prov_${this.sent.length}` });
  }
}

describe('templates', () => {
  it('renders the sign in code in html and text', async () => {
    const content = await signInCodeEmail({
      code: '123456',
      email: 'ada@orbit.local',
    });
    expect(content.subject).toBe('Your Orbit sign in code');
    expect(content.html).toContain('123456');
    expect(content.html).toContain('prefers-color-scheme: dark');
    expect(content.html).toContain('expires in five minutes');
    expect(content.html).toContain('can be used once');
    expect(content.text).toContain('123456');
    expect(content.text).toContain('expires in five minutes');
    expect(content.text).toContain('can be used once');
    expect(content.text).toContain('ada@orbit.local');
  });

  it('renders the reset password email with the url in html and text', async () => {
    const content = await resetPasswordEmail({
      url: 'https://orbit.local/api/auth/reset-password/tok123?callbackURL=/reset-password',
      email: 'ada@orbit.local',
    });
    expect(content.subject).toBe('Reset your Orbit password');
    expect(content.html).toContain(
      'https://orbit.local/api/auth/reset-password/tok123?callbackURL=/reset-password',
    );
    expect(content.text).toContain('reset-password/tok123');
    expect(content.text).toContain('ada@orbit.local');
  });

  it('renders the invite email', async () => {
    const content = await inviteEmail({
      organizationName: 'Acme',
      inviterName: 'Ada',
      role: 'admin',
      acceptUrl: 'https://orbit.local/invite/xyz',
      expiresAt: new Date('2026-12-14T18:30:00Z'),
    });
    expect(content.subject).toBe('Ada invited you to Acme on Orbit');
    expect(content.html).toContain('https://orbit.local/invite/xyz');
    expect(content.text).toContain('admin');
    for (const part of [content.html, content.text]) {
      expect(part).toContain('Dec 14, 2026');
      expect(part).toContain('6:30 PM UTC');
    }
  });

  it('renders the invite accepted email', async () => {
    const content = await inviteAcceptedEmail({ organizationName: 'Acme', memberName: 'Grace' });
    expect(content.subject).toBe('Grace joined Acme');
    expect(content.html).toContain('Grace');
    expect(content.text).toContain('Acme');
  });

  it('renders the issue assigned email', async () => {
    const content = await issueAssignedEmail({
      issueIdentifier: 'ORB-42',
      issueTitle: 'Fix the flux capacitor',
      assignerName: 'Ada',
      url: 'https://orbit.local/issue/ORB-42',
    });
    expect(content.subject).toBe('ORB-42 Fix the flux capacitor');
    expect(content.html).toContain('https://orbit.local/issue/ORB-42');
    expect(content.text).toContain('ORB-42');
  });

  it('renders the mention email and escapes user content', async () => {
    const content = await mentionEmail({
      actorName: 'Ada',
      context: 'ORB-42',
      excerpt: '<script>alert(1)</script> & "quoted"',
      url: 'https://orbit.local/issue/ORB-42#c1',
    });
    expect(content.html).not.toContain('<script>');
    expect(content.html).toContain('&lt;script&gt;');
    expect(content.html).toContain('https://orbit.local/issue/ORB-42#c1');
  });

  it('quotes a bounded conversation excerpt and opens the specific reply', async () => {
    const replyUrl = 'https://orbit.local/issue/ORB-7#comment-closeout';
    const message = await notificationEmail({
      type: 'comment_replied',
      actorName: 'Grace',
      title: 'Reply on ORB-7',
      body: `**Ready for review** ${'detail '.repeat(120)}hidden tail`,
      url: replyUrl,
      settingsUrl: 'https://orbit.local/settings/notifications',
    });
    for (const part of [message.html, message.text]) {
      expect(part).toContain('Grace');
      expect(part).toContain('Ready for review');
      expect(part).toContain(replyUrl);
      expect(part).not.toContain('**');
      expect(part).not.toContain('hidden tail');
    }
    expect(message.html).toContain('View reply');
    expect(message.html).toContain(senderLine);
    expect(message.text.endsWith(`\n\n${senderLine}`)).toBe(true);
  });

  it('opens the exact pull request comment and keeps the linked Orbit issue', async () => {
    const orbitUrl = 'https://orbit.local/open/example?next=%2Fissue%2FENG-42';
    const commentUrl = 'https://github.com/example/repo/pull/7#discussion_r123';
    const message = await notificationEmail({
      type: 'pr_comment',
      title: 'New inline comment on Fix navigation',
      actorName: 'Grace',
      body: 'Can we cover keyboard navigation?',
      url: orbitUrl,
      externalUrl: commentUrl,
      settingsUrl: 'https://orbit.local/settings/notifications',
    });
    expect(message.html).toContain(`href="${commentUrl}"`);
    expect(message.html).toContain(`href="${orbitUrl}"`);
    expect(message.text).toContain(`Open pull request discussion: ${commentUrl}`);
    expect(message.text).toContain(`Open in Orbit: ${orbitUrl}`);
  });

  it('renders the comment email', async () => {
    const content = await commentEmail({
      actorName: 'Grace',
      issueIdentifier: 'ORB-7',
      issueTitle: 'Ship it',
      excerpt: 'Looks good to me',
      url: 'https://orbit.local/issue/ORB-7',
    });
    expect(content.subject).toBe('Grace commented on ORB-7');
    expect(content.html).toContain('Looks good to me');
    expect(content.text).toContain('https://orbit.local/issue/ORB-7');
  });

  it('renders the digest email with every section and item', async () => {
    const content = await digestEmail({
      organizationName: 'Acme',
      period: 'Week of 20 July',
      settingsUrl: 'https://orbit.local/settings/notifications#email-subscriptions',
      sections: [
        {
          title: 'Completed',
          items: [
            { title: 'ORB-1 Land the router', url: 'https://orbit.local/issue/ORB-1', meta: '2d' },
          ],
        },
        {
          title: 'In progress',
          items: [{ title: 'ORB-2 Realtime deltas', url: 'https://orbit.local/issue/ORB-2' }],
        },
      ],
    });
    expect(content.subject).toBe('Acme digest: Week of 20 July');
    expect(content.html).toContain('https://orbit.local/issue/ORB-1');
    expect(content.html).toContain('https://orbit.local/issue/ORB-2');
    for (const part of [content.html, content.text]) {
      expect(part).toContain('https://orbit.local/settings/notifications#email-subscriptions');
      expect(part).toContain('Manage or unsubscribe');
    }
    expect(content.text).toContain('COMPLETED');
    expect(content.text).toContain('IN PROGRESS');
  });

  it('names Orbit by Noveum as the sender of every email', async () => {
    const settingsUrl = 'https://orbit.local/settings/notifications';
    const emails = await Promise.all([
      signInCodeEmail({ code: '123456', email: 'ada@orbit.local' }),
      resetPasswordEmail({ url: 'https://orbit.local/reset', email: 'ada@orbit.local' }),
      inviteEmail({
        organizationName: 'Acme',
        inviterName: 'Ada',
        role: 'member',
        acceptUrl: 'https://orbit.local/invite/abc',
      }),
      inviteAcceptedEmail({ organizationName: 'Acme', memberName: 'Grace', settingsUrl }),
      issueAssignedEmail({
        issueIdentifier: 'ORB-7',
        issueTitle: 'Ship it',
        assignerName: 'Ada',
        url: 'https://orbit.local/issue/ORB-7',
        settingsUrl,
      }),
      mentionEmail({
        actorName: 'Ada',
        context: 'ORB-7',
        excerpt: 'Ping',
        url: 'https://orbit.local/issue/ORB-7',
        settingsUrl,
      }),
      commentEmail({
        actorName: 'Ada',
        issueIdentifier: 'ORB-7',
        issueTitle: 'Ship it',
        excerpt: 'Done',
        url: 'https://orbit.local/issue/ORB-7',
        settingsUrl,
      }),
      digestEmail({ organizationName: 'Acme', period: 'Today', sections: [], settingsUrl }),
    ]);
    for (const email of emails) {
      expect(email.html).toContain('Orbit');
      expect(email.html).toContain(' by Noveum');
      expect(email.html).toContain(senderLine);
      expect(email.text.endsWith(`\n\n${senderLine}`)).toBe(true);
    }
    expect(senderLine).toBe('Sent by Orbit by Noveum, the task manager your workspace uses.');
  });

  it('keeps the Orbit by Noveum wordmark on one line on narrow screens', async () => {
    const { html } = await inviteEmail({
      organizationName: 'Acme',
      inviterName: 'Ada',
      role: 'member',
      acceptUrl: 'https://orbit.local/invite/abc',
    });
    const wordmark = html.match(
      /<p\b[^>]*style="([^"]*)"[^>]*>(?:(?!<\/p>)[\s\S])*? by Noveum<\/span>/,
    );
    expect(wordmark?.[1]).toContain('white-space:nowrap');
  });
});

describe('createEmailTransport', () => {
  it('builds a resend transport from the api key', () => {
    expect(createEmailTransport({ RESEND_API_KEY: 're_test_key' })).toBeInstanceOf(ResendTransport);
  });

  it('accepts a custom from address', () => {
    expect(
      createEmailTransport({ RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'Orbit <hi@orbit.dev>' }),
    ).toBeInstanceOf(ResendTransport);
  });

  it('refuses to build without an api key', () => {
    expect(() => createEmailTransport({})).toThrow(DomainError);
  });

  it('treats a blank api key as unset', () => {
    expect(() => createEmailTransport({ RESEND_API_KEY: '   ' })).toThrow(DomainError);
  });

  it('refuses a blank key passed straight to the transport', () => {
    expect(() => new ResendTransport('')).toThrow(DomainError);
  });
});

describe('sendEmail idempotency', () => {
  it('sends once and records the delivery', async () => {
    await withRollback(async (tx) => {
      const transport = new RecordingTransport();
      const key = `test_${randomUUIDv7()}`;
      const record = await sendEmail(
        tx,
        {
          to: 'ada@orbit.local',
          subject: 'Hello',
          html: '<p>Hello</p>',
          text: 'Hello',
          idempotencyKey: key,
          template: 'sign-in-code',
        },
        transport,
      );
      expect(transport.sent).toHaveLength(1);
      expect(record.status).toBe('sent');
      expect(record.providerId).toBe('prov_1');
      expect(record.sentAt).not.toBeNull();
      expect(record.template).toBe('sign-in-code');
    });
  });

  it('is a no-op for a repeated idempotency key and returns the original record', async () => {
    await withRollback(async (tx) => {
      const transport = new RecordingTransport();
      const key = `test_${randomUUIDv7()}`;
      const message = {
        to: 'ada@orbit.local',
        subject: 'Hello',
        html: '<p>Hello</p>',
        text: 'Hello',
        idempotencyKey: key,
        template: 'sign-in-code',
      };
      const first = await sendEmail(tx, message, transport);
      const second = await sendEmail(tx, { ...message, subject: 'Different' }, transport);
      expect(transport.sent).toHaveLength(1);
      expect(second.id).toBe(first.id);
      expect(second.subject).toBe('Hello');

      const rows = await tx
        .select()
        .from(emailDelivery)
        .where(eq(emailDelivery.idempotencyKey, key));
      expect(rows).toHaveLength(1);
    });
  });

  it('records a failure and rethrows a domain error', async () => {
    await withRollback(async (tx) => {
      const key = `test_${randomUUIDv7()}`;
      const transport = new RecordingTransport(new Error('resend exploded'));
      await expect(
        sendEmail(
          tx,
          {
            to: 'ada@orbit.local',
            subject: 'Hello',
            html: '<p>Hello</p>',
            text: 'Hello',
            idempotencyKey: key,
            template: 'sign-in-code',
          },
          transport,
        ),
      ).rejects.toThrow(DomainError);

      const rows = await tx
        .select()
        .from(emailDelivery)
        .where(eq(emailDelivery.idempotencyKey, key));
      expect(rows[0]?.status).toBe('failed');
      expect(rows[0]?.error).toBe('resend exploded');
    });
  });

  it('rejects an invalid message', async () => {
    await withRollback(async (tx) => {
      await expect(
        sendEmail(
          tx,
          {
            to: 'not-an-email',
            subject: 'Hello',
            html: '<p>Hello</p>',
            text: 'Hello',
            idempotencyKey: 'k',
            template: 'sign-in-code',
          },
          new RecordingTransport(),
        ),
      ).rejects.toThrow();
    });
  });
});
