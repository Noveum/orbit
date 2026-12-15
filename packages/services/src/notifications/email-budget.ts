import { and, eq, lte, schema, sql, type Transaction } from '@orbit/db';
import { NOTIFICATION_EMAIL_LIMIT, ROUTINE_EMAIL_LIMIT } from '@orbit/shared/constants';
import type { SQLWrapper } from 'drizzle-orm';

const reservation = schema.notificationEmailReservation;
const windowMs = 24 * 60 * 60 * 1000;

function cutoff(now: Date) {
  return new Date(now.getTime() - windowMs);
}

export function notificationEmailCapacity(
  userId: string | SQLWrapper,
  key: string | SQLWrapper,
  now: Date,
  priority: boolean,
) {
  const limit = priority ? NOTIFICATION_EMAIL_LIMIT : ROUTINE_EMAIL_LIMIT;
  return sql<boolean>`(select count(*) < ${limit} or coalesce(bool_or(${reservation.deliveryKey} = ${key}), false)
    from ${reservation}
    where ${reservation.userId} = ${userId} and ${reservation.reservedAt} > ${cutoff(now).toISOString()}::timestamptz)`;
}

export async function reserveNotificationEmail(
  tx: Transaction,
  userId: string,
  key: string,
  now: Date,
  priority: boolean,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`notification-email-budget:${userId}`}, 0))`,
  );
  const [result] = await tx.execute<{ available: boolean }>(
    sql`select ${notificationEmailCapacity(userId, key, now, priority)} as available`,
  );
  if (!result?.available) return false;
  await tx
    .delete(reservation)
    .where(and(eq(reservation.userId, userId), lte(reservation.reservedAt, cutoff(now))));
  await tx
    .insert(reservation)
    .values({ userId, deliveryKey: key, reservedAt: now })
    .onConflictDoUpdate({
      target: [reservation.userId, reservation.deliveryKey],
      set: { reservedAt: sql`greatest(${reservation.reservedAt}, excluded.reserved_at)` },
    });
  return true;
}
