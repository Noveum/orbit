import { and, asc, db, eq, gte, inArray, isNull, or, schema, sql } from '@orbit/db';
import type { EmailTransport } from '@orbit/services/email';
import {
  DEFAULT_SETTINGS,
  localMinutes,
  notificationEmailCapacity,
  reserveNotificationEmail,
} from '@orbit/services/notifications';
import { DEFAULT_EMAIL_TYPES, NOTIFICATION_TYPES } from '@orbit/shared/constants';
import { calendarDateLabel } from '../analytics/filter.ts';
import { storedReportingTimezone } from '../analytics/timezone.ts';
import type { Executor } from '../internal.ts';
import { findPrincipal } from '../org/member-service.ts';
import { addDays } from '../work/issue-predicates.ts';
import { buildWeeklyReport, type ReportCalendar } from './weekly-report.ts';

const {
  member,
  user,
  organization,
  notificationSetting: settings,
  emailDelivery: delivery,
  notificationPreference: preference,
} = schema;
const batchSize = 12;

function dueCalendar(now: Date, zone: string): ReportCalendar | null {
  const timezone = storedReportingTimezone(zone);
  const today = calendarDateLabel(now, timezone);
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  if (weekday !== 1 && weekday !== 2) return null;
  if (weekday === 1 && localMinutes(now, timezone) < 9 * 60) return null;
  return { timezone, today, monday: addDays(today, 1 - weekday) };
}

function eligible(
  database: Executor,
  now: Date,
  zone: string,
  calendar: ReportCalendar,
  memberId?: string,
) {
  const minutes = localMinutes(now, calendar.timezone);
  const clock = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const start = sql`coalesce(${settings.quietHoursStart},${DEFAULT_SETTINGS.quietHoursStart})`;
  const end = sql`coalesce(${settings.quietHoursEnd},${DEFAULT_SETTINGS.quietHoursEnd})`;
  const key = sql<string>`concat('weekly:',${member.id},':',${calendar.monday}::text)`;
  const disabled = database
    .select({ type: preference.type })
    .from(preference)
    .where(
      and(
        eq(preference.userId, user.id),
        eq(preference.channel, 'email'),
        eq(preference.enabled, false),
        inArray(preference.type, [...DEFAULT_EMAIL_TYPES]),
      ),
    );
  const enabled = database
    .select({ type: preference.type })
    .from(preference)
    .where(
      and(
        eq(preference.userId, user.id),
        eq(preference.channel, 'email'),
        eq(preference.enabled, true),
        inArray(preference.type, [...NOTIFICATION_TYPES]),
      ),
    );
  return database
    .select({
      id: member.id,
      userId: user.id,
      email: user.email,
      workspace: organization.name,
      organizationId: organization.id,
      key,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .leftJoin(settings, eq(settings.userId, user.id))
    .leftJoin(delivery, eq(delivery.idempotencyKey, key))
    .where(
      and(
        memberId === undefined ? undefined : eq(member.id, memberId),
        eq(user.timezone, zone),
        eq(user.emailVerified, true),
        eq(member.isAgent, false),
        isNull(organization.deletionRequestedAt),
        sql`coalesce(${settings.digestEnabled},true)`,
        sql`((select count(*) from (${disabled}) disabled_types) < ${DEFAULT_EMAIL_TYPES.length} or exists ${enabled})`,
        notificationEmailCapacity(user.id, key, now, false),
        sql`(not coalesce(${settings.quietHoursEnabled},true) or case when ${start} < ${end} then ${clock} < ${start} or ${clock} >= ${end} when ${start} > ${end} then ${clock} >= ${end} and ${clock} < ${start} else true end)`,
        or(
          isNull(delivery.id),
          now.getUTCMinutes() % 15 === 0
            ? and(
                eq(delivery.status, 'failed'),
                eq(delivery.toEmail, user.email),
                gte(delivery.createdAt, retrySince(now)),
              )
            : undefined,
        ),
      ),
    )
    .orderBy(sql`${delivery.id} asc nulls first`, asc(member.id));
}

function retrySince(now: Date) {
  return new Date(now.getTime() - 23 * 60 * 60_000);
}

export async function deliverWeeklyReports(now = new Date(), transport?: EmailTransport) {
  let delivered = 0;
  let failed = 0;
  if (![0, 1, 2, 3].includes(now.getUTCDay())) return { delivered, failed };
  const zones = await db
    .selectDistinct({ zone: user.timezone })
    .from(user)
    .where(eq(user.emailVerified, true))
    .orderBy(asc(user.timezone));
  const { claimEmail, sendClaimedEmail, weeklyEmail } = await import('@orbit/services/email');
  for (const { zone } of zones) {
    const calendar = dueCalendar(now, zone);
    if (calendar === null) continue;
    const candidates = await eligible(db, now, zone, calendar).limit(
      batchSize - delivered - failed,
    );
    for (const candidate of candidates) {
      const claim = await db.transaction(async (tx) => {
        const [current] = await eligible(tx, now, zone, calendar, candidate.id)
          .limit(1)
          .for('update', { of: [member, user], skipLocked: true });
        if (!current) return null;
        const principal = await findPrincipal(current.userId, current.organizationId, tx);
        if (
          !(
            principal &&
            (await reserveNotificationEmail(tx, current.userId, current.key, now, false))
          )
        )
          return null;
        const appUrl = process.env['NEXT_PUBLIC_APP_URL'] ?? process.env['APP_URL'];
        if (!appUrl) throw new Error('An app URL is required for weekly reports.');
        const report = await buildWeeklyReport(tx, principal, current.workspace, calendar, appUrl);
        const content = await weeklyEmail(report);
        return await claimEmail(
          tx,
          { ...content, to: current.email, template: 'weekly-report', idempotencyKey: current.key },
          retrySince(now),
        );
      });
      if (!claim) continue;
      try {
        await sendClaimedEmail(db, claim, transport);
        delivered++;
      } catch {
        failed++;
      }
    }
    if (delivered + failed >= batchSize) break;
  }
  return { delivered, failed };
}
