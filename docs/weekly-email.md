<script setup>
import { withBase } from 'vitepress'
</script>

# Orbit email

<a :href="withBase('/email-previews.html')" target="_blank">Open the HTML preview gallery</a> to scroll through all 38 sample messages in light or dark. Selecting a sample link reveals its destination. The gallery includes the three transactional emails (sign-in code, password reset and workspace invitation), all 25 event types sent by the notification worker, and standard, large-workspace and quiet weekly reports. The additional templates are exported by the email package for invitation acceptance, assignment, mention, comment and activity digests. The live worker renders these events from their stored title and body. Issue notifications also include the current description excerpt, estimate, status, priority, due date and visible project.

Run `bun scripts/email-previews.ts` to generate the gallery and individual HTML files under `extras/email-previews`. Open `index.html` locally. Copy it to `docs/public/email-previews.html` when updating the checked-in gallery.

## Notification volume

By default Orbit emails comments, replies, mentions, assignments, priority changes, access requests and grants, project updates, reminders, and pull request reviews, comments, outcomes and failing checks. Status changes, reactions, followed activity, document edits, stale projects, triage and workspace membership events are opt-in under **Settings → Notifications → Customize Email**. Saved choices take precedence.

Each person receives at most five activity emails per rolling 24 hours across all their workspaces. Weekly reports and opt-in activity can use the first three slots. Comments and other default-on activity can use all five. Extra event emails are skipped. The original in-app notifications follow the person's inbox preferences. Orbit checks whether a notification was read or dismissed before its first send. Retrying a delivery uses the same reservation. Account sign-in, password resets and invitations have independent delivery.

## Weekly report

The notification scheduler starts sending on Monday at 09:00 in each recipient's profile timezone. It processes bounded batches on Monday and Tuesday, respects quiet hours and sends one report per workspace membership and local week. Verified human members can turn it off under **Settings → Notifications → Weekly email report**. Turning off all email notifications also suppresses the report. The footer opens **Email subscriptions** in notification settings. **Unsubscribe from notification emails** immediately turns off activity and weekly email across workspaces. Inbox, Slack, sign-in, password reset and invitation delivery keep their own settings.

Team burn counts completed issues and their estimated points during the previous local Monday through Sunday. Unestimated issues contribute zero points. Personal points use Orbit's completion attribution. Project progress counts completed issues out of visible, non-canceled issues. The line chart compares team points (solid) with your points (dashed) on the same scale. A seven-day table gives the exact points and issue counts in HTML and plain text. The project count covers every visible, unarchived project. The email highlights up to five, ranking unfinished projects by health, missed target and overdue work. The portfolio link opens the full list.

Weekly claims have a five-minute lease. A later scheduler run can recover a report through the end of the local reporting week, including a claim that never reached the provider. After the first transport attempt, Orbit only replays within 23 hours, using the original Resend idempotency key. A provider conflict on changed content ends retries. The scheduler checks the recipient, current access and preferences again before recovery. Existing claims without a known attempt time use their original creation time for the retry cutoff.

**Sprint burndown** shows up to two visible active sprints, with the earliest end date first. It uses the same point history and working-day calendar as Sprint Insights. The solid line shows observed remaining points and stops at the last observation. The dashed line shows the ideal plan through the end of the sprint. Each card includes scope, remaining points, the five most recent daily readings, and a link to Sprint Insights with the same points measure selected.

The personal lists use open assignments as of delivery. Due today belongs to the current week. Later and undated assignments appear under other assignments. Each list shows up to four issues and its full count. Rows include a description excerpt, workflow state, priority, estimate, due date and the last update date and the visible project's name and status. Email links retain the originating workspace through sign-in. Members with a different active workspace can switch before opening the destination.
