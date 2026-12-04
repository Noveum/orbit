export const NOTIFICATION_TYPES = [
  'issue_assigned',
  'issue_unassigned',
  'issue_status_changed',
  'issue_priority_changed',
  'comment_created',
  'comment_replied',
  'mention',
  'reaction',
  'subscription_activity',
  'document_changed',
  'doc_access_requested',
  'doc_access_granted',
  'project_update',
  'project_stale',
  'reminder_due',
  'triage_added',
  'invite_accepted',
  'member_joined',
  'pr_review_requested',
  'pr_comment',
  'pr_review_submitted',
  'pr_approved',
  'pr_merged',
  'pr_closed',
  'pr_checks_failed',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NOTIFICATION_EMAIL_LIMIT = 5;
export const ROUTINE_EMAIL_LIMIT = 3;

export const DEFAULT_EMAIL_TYPES = [
  'issue_assigned',
  'issue_unassigned',
  'issue_priority_changed',
  'comment_created',
  'comment_replied',
  'mention',
  'doc_access_requested',
  'doc_access_granted',
  'project_update',
  'reminder_due',
  'pr_review_requested',
  'pr_comment',
  'pr_review_submitted',
  'pr_approved',
  'pr_merged',
  'pr_closed',
  'pr_checks_failed',
] as const satisfies readonly NotificationType[];

const defaultEmailTypes: ReadonlySet<string> = new Set(DEFAULT_EMAIL_TYPES);
export function emailEnabledByDefault(type: string): boolean {
  return defaultEmailTypes.has(type);
}

export const PULL_REQUEST_NOTIFICATION_TYPES = [
  'pr_review_requested',
  'pr_comment',
  'pr_review_submitted',
  'pr_approved',
  'pr_merged',
  'pr_closed',
  'pr_checks_failed',
] as const satisfies readonly NotificationType[];

export function isPullRequestNotification(type: NotificationType): boolean {
  return (PULL_REQUEST_NOTIFICATION_TYPES as readonly string[]).includes(type);
}

export const STATUS_CHANGE_NOTIFICATION_TYPES = [
  'issue_status_changed',
  'issue_priority_changed',
  'issue_assigned',
  'issue_unassigned',
  'triage_added',
] as const satisfies readonly NotificationType[];

export function isStatusChangeNotification(type: string): boolean {
  return (STATUS_CHANGE_NOTIFICATION_TYPES as readonly string[]).includes(type);
}

export const NOTIFICATION_CHANNELS = ['inbox', 'email', 'slack', 'slack_dm', 'push'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_REASONS = [
  'assigned',
  'mentioned',
  'subscribed',
  'commented',
  'state_changed',
  'review_requested',
  'review_approved',
  'pull_request_merged',
  'due_soon',
  'stale',
  'access_requested',
  'access_granted',
  'manual',
] as const;
export type NotificationReason = (typeof NOTIFICATION_REASONS)[number];

export type NotificationAudience = 'personal' | 'broadcast';

export const NOTIFICATION_AUDIENCE_BY_REASON = {
  assigned: 'personal',
  mentioned: 'personal',
  subscribed: 'personal',
  commented: 'personal',
  state_changed: 'broadcast',
  review_requested: 'personal',
  review_approved: 'broadcast',
  pull_request_merged: 'broadcast',
  due_soon: 'broadcast',
  stale: 'personal',
  access_requested: 'personal',
  access_granted: 'personal',
  manual: 'broadcast',
} as const satisfies Record<NotificationReason, NotificationAudience>;

export const NOTIFICATION_TYPE_LABELS: Record<NotificationType, string> = {
  issue_assigned: 'Issue assigned',
  issue_unassigned: 'Issue unassigned',
  issue_status_changed: 'Status changed',
  issue_priority_changed: 'Priority changed',
  triage_added: 'Added to triage',
  mention: 'Mention',
  comment_created: 'New comment',
  comment_replied: 'Reply to your comment',
  reaction: 'Reaction',
  document_changed: 'Document changed',
  doc_access_requested: 'Document access requested',
  doc_access_granted: 'Document access granted',
  project_update: 'Project update',
  project_stale: 'Project stale',
  reminder_due: 'Reminder due',
  subscription_activity: 'Activity you follow',
  invite_accepted: 'Invite accepted',
  member_joined: 'Member joined',
  pr_review_requested: 'Review requested',
  pr_comment: 'Pull request comment',
  pr_review_submitted: 'Review submitted',
  pr_approved: 'Pull request approved',
  pr_merged: 'Pull request merged',
  pr_closed: 'Pull request closed',
  pr_checks_failed: 'Checks failed',
};
