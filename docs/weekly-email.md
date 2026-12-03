<script setup>
import { withBase } from 'vitepress'
</script>

# Orbit email

<a :href="withBase('/email-previews.html')" target="_blank">Open the HTML preview gallery</a> to browse sample messages in light and dark. The gallery includes the three transactional emails (sign-in code, password reset and workspace invitation), all 25 event types sent by the notification worker, and busy and quiet weekly reports. The additional templates are exported by the email package for invitation acceptance, assignment, mention, comment and activity digests. The live worker renders these events from their stored notification title and body.

Run `bun scripts/email-previews.ts` to generate the gallery and individual HTML files under `extras/email-previews`. Open `index.html` locally. Copy it to `docs/public/email-previews.html` when updating the checked-in gallery.

## Weekly report

The notification scheduler starts sending on Monday at 09:00 in each recipient's profile timezone. It processes bounded batches on Monday and Tuesday, respects quiet hours and sends one report per workspace membership and local week. Verified human members can turn it off under **Settings → Notifications → Weekly email report**. Turning off all email notifications also suppresses the report. The existing provider pause and Resend configuration apply.

Team burn counts completed issues and their estimated points during the previous local Monday through Sunday. Unestimated issues contribute zero points. Personal points use Orbit's completion attribution. Project progress counts completed issues out of visible, non-canceled issues. Every visible, unarchived project is listed with its health, target, completion count and number of overdue issues. The first eight also have progress bars.

The personal lists use open assignments as of delivery. Due today belongs to the current week. Later and undated assignments appear under other assignments. Each personal task list shows up to eight entries with its full count and a link to the workspace. Select the report's workspace in Orbit when following links from a multi-workspace account.
