import type { Database, Transaction } from '@orbit/db';
import { emailDelivery } from '@orbit/db/schema';
import { internal, toDomainError } from '@orbit/shared';
import { randomUUIDv7 } from '@orbit/shared/utils';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recoverableWeeklyEmail, weeklyLeaseMs, withinWeeklyRetryWindow } from './recovery.ts';
import { createEmailTransport, type EmailTransport, emailMessageSchema } from './transports.ts';

export { palette as emailPalette } from './layout.tsx';
export * from './templates.tsx';
export * from './transports.ts';
export * from './weekly.tsx';

export type EmailDatabase = Database | Transaction;

export type EmailDeliveryRecord = typeof emailDelivery.$inferSelect;

export const sendEmailSchema = emailMessageSchema.extend({
  template: z.string().trim().min(1).max(64),
});

export type SendEmailInput = z.infer<typeof sendEmailSchema>;

export async function sendEmail(
  database: EmailDatabase,
  input: SendEmailInput,
  transport: EmailTransport = createEmailTransport(),
): Promise<EmailDeliveryRecord> {
  const claim = await claimEmail(database, input);
  if (!claim) return await findDelivery(database, input.idempotencyKey.trim());
  return await sendClaimedEmail(database, claim, transport);
}

export async function claimEmail(
  database: EmailDatabase,
  input: SendEmailInput,
  weeklyAttemptAt?: Date,
) {
  const message = sendEmailSchema.parse(input);
  const lease = weeklyAttemptAt
    ? {
        leaseToken: randomUUIDv7(),
        leaseUntil: new Date(weeklyAttemptAt.getTime() + weeklyLeaseMs),
      }
    : {};
  const insert = database.insert(emailDelivery).values({
    id: randomUUIDv7(),
    idempotencyKey: message.idempotencyKey,
    toEmail: message.to,
    subject: message.subject,
    template: message.template,
    status: 'queued',
    ...lease,
    ...(weeklyAttemptAt && { createdAt: weeklyAttemptAt }),
  });
  const claim = weeklyAttemptAt
    ? insert.onConflictDoUpdate({
        target: emailDelivery.idempotencyKey,
        set: {
          ...lease,
          status: 'queued',
          error: null,
          subject: message.subject,
          firstAttemptAt: sql`case when ${emailDelivery.leaseToken} is null then coalesce(${emailDelivery.firstAttemptAt},${emailDelivery.createdAt}) else ${emailDelivery.firstAttemptAt} end`,
        },
        setWhere:
          and(recoverableWeeklyEmail(weeklyAttemptAt), eq(emailDelivery.toEmail, message.to)) ??
          sql`false`,
      })
    : insert.onConflictDoNothing({ target: emailDelivery.idempotencyKey });
  const [row] = await claim.returning();
  return row ? { row, message } : null;
}

export async function sendClaimedEmail(
  database: EmailDatabase,
  claim: { row: EmailDeliveryRecord; message: SendEmailInput },
  transport: EmailTransport = createEmailTransport(),
  now = new Date(),
) {
  const { row, message } = claim;
  const owned = and(
    eq(emailDelivery.id, row.id),
    row.leaseToken
      ? eq(emailDelivery.leaseToken, row.leaseToken)
      : isNull(emailDelivery.leaseToken),
  );

  if (row.leaseToken) {
    const [started] = await database
      .update(emailDelivery)
      .set({
        firstAttemptAt: sql`coalesce(${emailDelivery.firstAttemptAt}, ${now.toISOString()}::timestamptz)`,
      })
      .where(
        and(
          owned,
          eq(emailDelivery.status, 'queued'),
          gt(emailDelivery.leaseUntil, now),
          withinWeeklyRetryWindow(now),
        ),
      )
      .returning({ id: emailDelivery.id });
    if (!started) return row;
  }
  try {
    const result = await transport.send(message);
    const updated = await database
      .update(emailDelivery)
      .set({
        status: 'sent',
        providerId: result.providerId,
        sentAt: new Date(),
        leaseToken: null,
        leaseUntil: null,
      })
      .where(owned)
      .returning();
    return updated[0] ?? row;
  } catch (error) {
    const failure = toDomainError(error);
    const conflict =
      row.leaseToken &&
      z.object({ name: z.literal('invalid_idempotent_request') }).safeParse(failure.cause).success;
    await database
      .update(emailDelivery)
      .set({ status: conflict ? 'ambiguous' : 'failed', error: failure.message })
      .where(owned);
    throw failure;
  }
}

export async function findDelivery(
  database: EmailDatabase,
  idempotencyKey: string,
): Promise<EmailDeliveryRecord> {
  const rows = await database
    .select()
    .from(emailDelivery)
    .where(eq(emailDelivery.idempotencyKey, idempotencyKey))
    .limit(1);
  const existing = rows[0];
  if (existing === undefined) throw internal('That email delivery record disappeared.');
  return existing;
}
