import type { NotificationType } from '@orbit/shared/constants';

export interface NotificationGroup {
  readonly title: string;
  readonly types: readonly NotificationType[];
}

export { NOTIFICATION_TYPE_LABELS } from '@orbit/shared/constants';

export const NOTIFICATION_GROUPS: readonly NotificationGroup[] = [
  {
    title: 'Issues',
    types: [
      'issue_assigned',
      'issue_unassigned',
      'issue_status_changed',
      'issue_priority_changed',
      'triage_added',
    ],
  },
  {
    title: 'Comments and mentions',
    types: ['mention', 'comment_created', 'comment_replied', 'reaction'],
  },
  {
    title: 'Documents',
    types: ['document_changed', 'doc_access_requested', 'doc_access_granted'],
  },
  {
    title: 'Projects and reminders',
    types: ['project_update', 'project_stale', 'reminder_due', 'subscription_activity'],
  },
  {
    title: 'Workspace',
    types: ['invite_accepted', 'member_joined'],
  },
  {
    title: 'Pull requests',
    types: [
      'pr_review_requested',
      'pr_comment',
      'pr_review_submitted',
      'pr_approved',
      'pr_merged',
      'pr_closed',
      'pr_checks_failed',
    ],
  },
];
