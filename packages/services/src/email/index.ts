import type { Database, Transaction } from '@orbit/db';
import { emailDelivery } from '@orbit/db/schema';
import { internal, toDomainError } from '@orbit/shared';
import { randomUUIDv7 } from '@orbit/shared/utils';
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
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
  retryFailedSince?: Date,
) {
  const message = sendEmailSchema.parse(input);
  const insert = database.insert(emailDelivery).values({
    id: randomUUIDv7(),
    idempotencyKey: message.idempotencyKey,
    toEmail: message.to,
    subject: message.subject,
    template: message.template,
    status: 'queued',
  });
  const claim =
    retryFailedSince === undefined
      ? insert.onConflictDoNothing({ target: emailDelivery.idempotencyKey })
      : insert.onConflictDoUpdate({
          target: emailDelivery.idempotencyKey,
          set: { status: 'queued', error: null, subject: message.subject },
          setWhere:
            and(
              eq(emailDelivery.status, 'failed'),
              eq(emailDelivery.toEmail, message.to),
              gte(emailDelivery.createdAt, retryFailedSince),
            ) ?? sql`false`,
        });
  const claimed = await claim.returning();

  const row = claimed[0];
  return row ? { row, message } : null;
}

export async function sendClaimedEmail(
  database: EmailDatabase,
  claim: { row: EmailDeliveryRecord; message: SendEmailInput },
  transport: EmailTransport = createEmailTransport(),
) {
  const { row, message } = claim;

  try {
    const result = await transport.send(message);
    const updated = await database
      .update(emailDelivery)
      .set({ status: 'sent', providerId: result.providerId, sentAt: new Date() })
      .where(eq(emailDelivery.id, row.id))
      .returning();
    return updated[0] ?? row;
  } catch (error) {
    const failure = toDomainError(error);
    await database
      .update(emailDelivery)
      .set({ status: 'failed', error: failure.message })
      .where(eq(emailDelivery.id, row.id));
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
