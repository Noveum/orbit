import {
  emailEnabledByDefault,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TYPES,
  type NotificationChannel,
  type NotificationType,
} from '@orbit/shared';
import { slackFeatureEnabled } from '../slack/feature.ts';

export interface PreferenceRow {
  readonly userId: string;
  readonly channel: string;
  readonly type: string;
  readonly enabled: boolean;
}

export interface DefaultPreference {
  readonly channel: NotificationChannel;
  readonly type: NotificationType;
  readonly enabled: boolean;
}

export interface NotificationSettings {
  readonly quietHoursEnabled: boolean;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly urgentBypassEnabled: boolean;
  readonly digestEnabled: boolean;
}

export const DEFAULT_SETTINGS: NotificationSettings = {
  quietHoursEnabled: true,
  quietHoursStart: '18:00',
  quietHoursEnd: '09:00',
  urgentBypassEnabled: true,
  digestEnabled: true,
};

export function defaultPreferences(): DefaultPreference[] {
  const matrix: DefaultPreference[] = [];
  const slackEnabled = slackFeatureEnabled();
  for (const channel of NOTIFICATION_CHANNELS) {
    for (const type of NOTIFICATION_TYPES) {
      matrix.push({
        channel,
        type,
        enabled:
          channel === 'slack' || channel === 'slack_dm'
            ? slackEnabled
            : channel !== 'email' || emailEnabledByDefault(type),
      });
    }
  }
  return matrix;
}

export function preferenceKey(userId: string, channel: string, type: string): string {
  return `${userId}:${channel}:${type}`;
}

export function preferenceIndex(rows: readonly PreferenceRow[]): Map<string, boolean> {
  return new Map(
    rows.map((row) => [preferenceKey(row.userId, row.channel, row.type), row.enabled]),
  );
}

export function isChannelEnabled(
  preferences: ReadonlyMap<string, boolean>,
  userId: string,
  channel: NotificationChannel,
  type: NotificationType,
): boolean {
  return (
    preferences.get(preferenceKey(userId, channel, type)) ??
    (channel !== 'email' || emailEnabledByDefault(type))
  );
}
