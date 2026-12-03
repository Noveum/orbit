import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  NOTIFICATION_TYPE_LABELS,
  NOTIFICATION_TYPES,
  type NotificationType,
} from '@orbit/shared/constants';
import {
  commentEmail,
  digestEmail,
  type EmailContent,
  inviteAcceptedEmail,
  inviteEmail,
  issueAssignedEmail,
  mentionEmail,
  notificationEmail,
  resetPasswordEmail,
  signInCodeEmail,
} from '../packages/services/src/email/templates.tsx';
import { type WeeklyReport, weeklyEmail } from '../packages/services/src/email/weekly.tsx';

const output = resolve(process.argv[2] ?? 'extras/email-previews');
const base = 'https://orbit.example';
const workspace = 'Northstar';
const issue = {
  issueIdentifier: 'ENG-142',
  issueTitle: 'Finish the workspace switcher',
  url: `${base}/issue/ENG-142`,
};
const actorName = 'Maya Chen';
const email = 'ada@example.com';
const excerpt =
  'The new switcher is ready for keyboard testing. Can you check the focus order before we ship?';
const report: WeeklyReport = {
  workspace,
  personalPoints: 8,
  appUrl: base,
  period: 'Nov 23 – Nov 29, 2026 · Asia/Kolkata',
  days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label, i) => ({
    label,
    points: [3, 8, 5, 2, 6, 0, 0][i] ?? 0,
    issues: [1, 3, 2, 1, 2, 0, 0][i] ?? 0,
  })),
  overdue: {
    total: 1,
    rows: [
      {
        title: 'ENG-128 · Review the migration checklist',
        meta: 'In review · Due 2026-11-27',
        url: `${base}/issue/ENG-128`,
      },
    ],
  },
  upcoming: {
    total: 2,
    rows: [
      {
        title: 'ENG-142 · Finish the workspace switcher',
        meta: 'In progress · Due 2026-12-01',
        url: issue.url,
      },
      {
        title: 'DES-31 · Validate keyboard navigation',
        meta: 'Todo · Due 2026-12-03',
        url: `${base}/issue/DES-31`,
      },
    ],
  },
  assigned: {
    total: 1,
    rows: [
      {
        title: 'ENG-155 · Document the handoff',
        meta: 'Backlog · No due date',
        url: `${base}/issue/ENG-155`,
      },
    ],
  },
  projects: {
    total: 2,
    rows: [
      {
        title: 'Workspace switcher',
        meta: 'In progress · On track · Target 2026-12-04',
        scope: 16,
        overdue: 1,
        done: 12,
        url: `${base}/projects/workspace-switcher`,
      },
      {
        title: 'Keyboard navigation',
        meta: 'In progress · At risk · Target 2026-12-11',
        scope: 10,
        overdue: 2,
        done: 4,
        url: `${base}/projects/keyboard-navigation`,
      },
    ],
  },
};

const events = {
  issue_assigned: ['Maya assigned ENG-142 to you', 'Finish the workspace switcher'],
  issue_unassigned: ['You were unassigned from ENG-142', 'Maya will take the next pass.'],
  issue_status_changed: ['ENG-142 moved to In review', 'Finish the workspace switcher'],
  issue_priority_changed: ['ENG-142 is now high priority', 'Review is due before Thursday.'],
  comment_created: ['Maya commented on ENG-142', excerpt],
  comment_replied: ['Maya replied to your comment', 'The new build includes that fix.'],
  mention: ['Maya mentioned you in ENG-142', excerpt],
  reaction: ['Maya reacted to your comment', 'Looks good to ship.'],
  subscription_activity: ['An issue you follow changed', 'ENG-142 has a new target date.'],
  document_changed: ['Release playbook was updated', 'Maya revised the rollout sequence.'],
  doc_access_requested: ['Jon requested document access', 'Release playbook'],
  doc_access_granted: ['You can now read Release playbook', 'Maya granted your request.'],
  project_update: ['Workspace switcher is on track', 'The first keyboard walkthrough is complete.'],
  project_stale: [
    'Workspace switcher needs an update',
    'The last project update was two weeks ago.',
  ],
  reminder_due: ['Your reminder for ENG-142 is due', 'Review the focus order.'],
  triage_added: ['New issue in Engineering triage', 'The switcher loses focus after a refresh.'],
  invite_accepted: ['Jon accepted your invitation', 'Jon joined Northstar as a member.'],
  member_joined: ['Jon joined Northstar', 'Your workspace has a new member.'],
  pr_review_requested: ['Maya requested your review', 'northstar/web #46 · Workspace switcher'],
  pr_comment: ['Maya commented on pull request #46', 'Could we cover the empty state too?'],
  pr_review_submitted: ['Jon reviewed pull request #46', 'Two small changes to the keyboard flow.'],
  pr_approved: ['Jon approved pull request #46', 'Workspace switcher is ready to merge.'],
  pr_merged: ['Pull request #46 was merged', 'Workspace switcher landed on main.'],
  pr_closed: ['Pull request #47 was closed', 'The changes moved to pull request #46.'],
  pr_checks_failed: [
    'Checks failed on pull request #46',
    'Keyboard navigation tests failed on the latest commit.',
  ],
} satisfies Record<NotificationType, readonly [string, string]>;

const previews: { id: string; label: string; group: string; content: EmailContent }[] = [];
async function add(group: string, id: string, label: string, content: Promise<EmailContent>) {
  previews.push({ id, label, group, content: await content });
}

await add('Weekly report', 'weekly', 'Weekly report', weeklyEmail(report));
const empty = { total: 0, rows: [] };
await add(
  'Weekly report',
  'weekly-empty',
  'Quiet week',
  weeklyEmail({
    ...report,
    personalPoints: 0,
    days: report.days.map((day) => ({ ...day, issues: 0, points: 0 })),
    projects: empty,
    upcoming: empty,
    assigned: empty,
    overdue: empty,
  }),
);
await add('Transactional', 'sign-in', 'Sign-in code', signInCodeEmail({ code: '682104', email }));
await add(
  'Transactional',
  'password-reset',
  'Password reset',
  resetPasswordEmail({ email, url: `${base}/reset-password/sample` }),
);
await add(
  'Transactional',
  'invitation',
  'Workspace invitation',
  inviteEmail({
    organizationName: workspace,
    inviterName: actorName,
    role: 'member',
    acceptUrl: `${base}/invite/sample`,
  }),
);
for (const type of NOTIFICATION_TYPES) {
  const [title, body] = events[type];
  await add(
    'Live notifications',
    type,
    NOTIFICATION_TYPE_LABELS[type],
    notificationEmail({ type, title, body, url: `${base}/inbox` }),
  );
}
await add(
  'Additional templates',
  'accepted',
  'Invitation accepted',
  inviteAcceptedEmail({ organizationName: workspace, memberName: 'Jon Reyes' }),
);
await add(
  'Additional templates',
  'assignment',
  'Issue assignment',
  issueAssignedEmail({ ...issue, assignerName: actorName }),
);
await add(
  'Additional templates',
  'mention-template',
  'Mention excerpt',
  mentionEmail({ actorName, context: 'ENG-142', excerpt, url: issue.url }),
);
await add(
  'Additional templates',
  'comment-template',
  'Issue comment',
  commentEmail({ ...issue, actorName, excerpt }),
);
await add(
  'Additional templates',
  'digest',
  'Activity digest',
  digestEmail({
    organizationName: workspace,
    period: 'Week of November 23',
    sections: [
      {
        title: 'In review',
        items: [{ title: issue.issueTitle, url: issue.url, meta: issue.issueIdentifier }],
      },
    ],
  }),
);
await mkdir(output, { recursive: true });
for (const preview of previews)
  await writeFile(resolve(output, `${preview.id}.html`), preview.content.html);
const options = [...new Set(previews.map((p) => p.group))]
  .map(
    (group) =>
      `<optgroup label="${group}">${previews
        .filter((p) => p.group === group)
        .map((p) => `<option value="${p.id}.html">${p.label}</option>`)
        .join('')}</optgroup>`,
  )
  .join('');
await writeFile(
  resolve(output, 'index.html'),
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Orbit email previews</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f5f7;color:#1c1f27;font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}header{background:#fff;padding:12px 20px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;border-bottom:1px solid #d8dbe1}h1{font-size:16px;margin:0 auto 0 0}label{display:flex;align-items:center;gap:6px}select,a{font:inherit;padding:6px;color:#343a47}iframe{display:block;width:100%;height:calc(100dvh - 60px);border:0}body:has(#theme option[value=dark]:checked) iframe{color-scheme:dark}body:has(#theme option[value=light]:checked) iframe{color-scheme:light}@media(max-width:600px){iframe{height:calc(100dvh - 105px)}}
</style></head><body><header><h1>Orbit email previews</h1><label>Email <select id="mail">${options}</select></label><label>Theme <select id="theme"><option value="light">Light</option><option value="dark">Dark</option></select></label><a href="weekly.html" id="open">Open HTML</a></header><iframe title="Rendered email" id="preview" src="weekly.html"></iframe><script>
const emails=${JSON.stringify(Object.fromEntries(previews.map((p) => [`${p.id}.html`, p.content.html]))).replaceAll('<', '\\u003c')};
const mail=document.getElementById('mail');
const theme=document.getElementById('theme');
const openEmail=document.getElementById('open');
function showEmail(){
  const query=theme.value==='dark'?'all':'not all';
  document.getElementById('preview').srcdoc=emails[mail.value].replace('@media (prefers-color-scheme: dark)', ['@media',query].join(' '));
  URL.revokeObjectURL(openEmail.href);
  openEmail.href=URL.createObjectURL(new Blob([emails[mail.value]],{type:'text/html'}));
}
mail.addEventListener('change',showEmail);
theme.addEventListener('change',showEmail);
showEmail();
</script></body></html>`,
);
console.log(`Rendered ${previews.length} emails to ${output}`);
