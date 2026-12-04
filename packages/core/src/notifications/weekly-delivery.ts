import { and, asc, db, eq, inArray, isNull, or, schema, sql } from '@orbit/db';
import type { EmailTransport } from '@orbit/services/email';
import { recoverableWeeklyEmail } from '@orbit/services/email/recovery';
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

function dueCalendar(now: Date, zone: string) {
  const timezone = storedReportingTimezone(zone);
  const today = calendarDateLabel(now, timezone);
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  return {
    timezone,
    today,
    monday: addDays(today, -((weekday + 6) % 7)),
    newReports: weekday === 2 || (weekday === 1 && localMinutes(now, timezone) >= 9 * 60),
  };
}

function eligible(
  database: Executor,
  now: Date,
  zone: string,
  calendar: ReportCalendar & { newReports: boolean },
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
      started: delivery.createdAt,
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
          calendar.newReports ? isNull(delivery.id) : undefined,
          and(eq(delivery.toEmail, user.email), recoverableWeeklyEmail(now)),
        ),
      ),
    )
    .orderBy(sql`${delivery.id} asc nulls last`, asc(member.id));
}

async function claimWeeklyReport(
  now: Date,
  zone: string,
  calendar: ReturnType<typeof dueCalendar>,
  memberId: string,
) {
  const { claimEmail, weeklyEmail } = await import('@orbit/services/email');
  return db.transaction(async (tx) => {
    const [current] = await eligible(tx, now, zone, calendar, memberId)
      .limit(1)
      .for('update', { of: [member, user], skipLocked: true });
    if (!current) return null;
    const principal = await findPrincipal(current.userId, current.organizationId, tx);
    if (
      !(principal && (await reserveNotificationEmail(tx, current.userId, current.key, now, false)))
    )
      return null;
    const appUrl = process.env['NEXT_PUBLIC_APP_URL'] ?? process.env['APP_URL'];
    if (!appUrl) throw new Error('An app URL is required for weekly reports.');
    const report = await buildWeeklyReport(
      tx,
      principal,
      current.workspace,
      current.started
        ? { ...calendar, today: calendarDateLabel(current.started, calendar.timezone) }
        : calendar,
      appUrl,
      current.started ?? now,
    );
    const content = await weeklyEmail(report);
    return await claimEmail(
      tx,
      { ...content, to: current.email, template: 'weekly-report', idempotencyKey: current.key },
      now,
    );
  });
}

export async function deliverWeeklyReports(now = new Date(), transport?: EmailTransport) {
  const startTime = Date.now();
  let delivered = 0;
  let failed = 0;
  if (![0, 1, 2, 3].includes(now.getUTCDay())) {
    const [pending] = await db
      .select({ id: delivery.id })
      .from(delivery)
      .where(recoverableWeeklyEmail(now))
      .limit(1);
    if (!pending) return { delivered, failed };
  }
  const zones = await db
    .selectDistinct({ zone: user.timezone })
    .from(user)
    .where(eq(user.emailVerified, true))
    .orderBy(asc(user.timezone));
  const { sendClaimedEmail } = await import('@orbit/services/email');
  for (const { zone } of zones) {
    const calendar = dueCalendar(now, zone);
    const candidates = await eligible(db, now, zone, calendar).limit(
      batchSize - delivered - failed,
    );
    for (const candidate of candidates) {
      const claim = await claimWeeklyReport(now, zone, calendar, candidate.id);
      if (!claim) continue;
      try {
        const result = await sendClaimedEmail(
          db,
          claim,
          transport,
          new Date(now.getTime() + (Date.now() - startTime)),
        );
        if (result.status === 'sent') delivered++;
      } catch {
        failed++;
      }
    }
    if (delivered + failed >= batchSize) break;
  }
  return { delivered, failed };
}
