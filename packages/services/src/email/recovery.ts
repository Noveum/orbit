import { emailDelivery } from '@orbit/db/schema';
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

export const weeklyLeaseMs = 5 * 60_000;

export function withinWeeklyRetryWindow(now: Date) {
  return or(
    and(isNotNull(emailDelivery.leaseToken), isNull(emailDelivery.firstAttemptAt)),
    gte(
      sql`coalesce(${emailDelivery.firstAttemptAt}, ${emailDelivery.createdAt})`,
      new Date(now.getTime() - 23 * 60 * 60_000).toISOString(),
    ),
  );
}

export function recoverableWeeklyEmail(now: Date) {
  return and(
    eq(emailDelivery.template, 'weekly-report'),
    inArray(emailDelivery.status, ['queued', 'failed']),
    withinWeeklyRetryWindow(now),
    or(
      lte(emailDelivery.leaseUntil, now),
      and(
        isNull(emailDelivery.leaseUntil),
        lte(emailDelivery.createdAt, new Date(now.getTime() - weeklyLeaseMs)),
      ),
    ),
  );
}
