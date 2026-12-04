import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  NOTIFICATION_TYPE_LABELS,
  NOTIFICATION_TYPES,
  type NotificationType,
} from '@orbit/shared/constants';
import { docCommentUrl, docUrl, issueCommentUrl, workspaceEmailUrl } from '@orbit/shared/utils';
import { NodeFilter, parseHTML } from 'linkedom';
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
const link = (path: string) => workspaceEmailUrl(base, 'northstar-sample', path);
const commentPath = issueCommentUrl('ENG-142', '019b1a70-de00-7000-8000-000000000042');
const docPath = docUrl('019b1a70-de00-7000-8000-000000000031');
const pullPath = '/pulls/019b1a70-de00-7000-8000-000000000046';
const settingsUrl = link('/settings/notifications#email-subscriptions');
const issue = {
  issueIdentifier: 'ENG-142',
  issueTitle: 'Finish the workspace switcher',
  url: link('/issue/ENG-142'),
};
const actorName = 'Maya Chen';
const occurredAt = new Date('2026-11-30T09:45:00Z');
const email = 'ada@example.com';
const excerpt =
  'The new switcher is ready for keyboard testing. Can you check the focus order before we ship?';
function work(
  identifier: string,
  title: string,
  project: string | null,
  estimate: number | null,
  detail: string,
) {
  return { identifier, title, project, estimate, detail, url: link(`/issue/${identifier}`) };
}
const report: WeeklyReport = {
  workspace,
  settingsUrl,
  issuesUrl: link('/my-issues'),
  projectsUrl: link('/projects'),
  sprints: [
    {
      number: 18,
      name: 'Sprint 18 · Workspace navigation',
      actualPace: 16 / 6,
      unestimated: 2,
      url: link('/sprints?sprint=18&tab=insights&measure=points'),
      days: Array.from({ length: 14 }, (_, index) => ({
        date: new Date(Date.UTC(2026, 10, 23 + index)).toISOString().slice(0, 10),
        calendarDay: index + 1,
        remaining: [32, 29, 29, 24, 19, 19, 19, 16][index] ?? null,
        scope: index <= 7 ? 32 : null,
        ideal: [32, 28.4, 24.9, 21.3, 17.8, 17.8, 17.8, 14.2, 10.7, 7.1, 3.6, 0, 0, 0][index] ?? 0,
      })),
    },
  ],
  projectTotal: 2,
  period: 'Nov 23 – Nov 29, 2026 · Asia/Kolkata',
  days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label, i) => ({
    label,
    personalPoints: [0, 3, 0, 0, 5, 0, 0][i] ?? 0,
    points: [3, 8, 5, 2, 6, 0, 0][i] ?? 0,
    issues: [1, 3, 2, 1, 2, 0, 0][i] ?? 0,
  })),
  developer: {
    completed: {
      total: 3,
      rows: [
        work(
          'ENG-137',
          'Restore focus after switching teams',
          'Keyboard navigation',
          5,
          'Completed Nov 27',
        ),
        work(
          'ENG-132',
          'Add the workspace shortcut to Help',
          'Workspace switcher',
          null,
          'Completed Nov 25',
        ),
        work(
          'ENG-119',
          'Keep the selected workspace on refresh',
          'Workspace switcher',
          3,
          'Completed Nov 24',
        ),
      ],
    },
    workedOn: {
      total: 2,
      rows: [
        work('ENG-142', issue.issueTitle, 'Workspace switcher', 5, 'Updated status · Nov 28'),
        work(
          'ENG-128',
          'Review the migration checklist',
          'Workspace switcher',
          2,
          'Commented · Nov 27',
        ),
      ],
    },
    unestimated: {
      total: 1,
      rows: [work('ENG-155', 'Document the handoff', null, null, 'Backlog')],
    },
    points: 8,
    previousPoints: 5,
    unestimatedCompleted: 1,
    openCount: 4,
    openPoints: 10,
  },
  overdue: {
    total: 1,
    rows: [
      {
        title: 'Review the migration checklist',
        identifier: 'ENG-128',
        description:
          'Verify the rollback steps against a fresh workspace before the release window.',
        due: 'Due Nov 27, 2026',
        state: 'In review',
        priority: 'High',
        estimate: '2 points',
        updated: 'Nov 28, 2026',
        project: 'Workspace switcher · In progress',
        url: link('/issue/ENG-128'),
      },
    ],
  },
  upcoming: {
    total: 2,
    rows: [
      {
        title: 'Finish the workspace switcher',
        identifier: 'ENG-142',
        description:
          'Restore the last active team and keep keyboard focus on the newly selected workspace.',
        due: 'Due Dec 1, 2026',
        state: 'In progress',
        priority: 'High',
        estimate: '5 points',
        updated: 'Nov 28, 2026',
        project: 'Workspace switcher · In progress',
        url: link('/issue/ENG-142'),
      },
      {
        title: 'Validate keyboard navigation',
        identifier: 'DES-31',
        description: 'Walk through the first-run flow with the keyboard and record any focus gaps.',
        due: 'Due Dec 3, 2026',
        state: 'Todo',
        priority: 'Medium',
        estimate: '3 points',
        updated: 'Nov 28, 2026',
        project: 'Keyboard navigation · Planned',
        url: link('/issue/DES-31'),
      },
    ],
  },
  assigned: {
    total: 1,
    rows: [
      {
        title: 'Document the handoff',
        identifier: 'ENG-155',
        description: 'Capture the release owner, sign-off criteria and remaining follow-ups.',
        due: 'No due date',
        state: 'Backlog',
        priority: 'Low',
        estimate: 'Unestimated',
        updated: 'Nov 28, 2026',
        project: null,
        url: link('/issue/ENG-155'),
      },
    ],
  },
  projects: [
    {
      title: 'Keyboard navigation',
      status: 'Planned',
      health: 'at_risk',
      target: 'Target Dec 11',
      scope: 10,
      weekDone: 4,
      weekPoints: 10,
      unestimatedOpen: 1,
      overdue: 2,
      done: 4,
      url: link('/projects/keyboard-navigation'),
    },
    {
      title: 'Workspace switcher',
      status: 'In progress',
      health: 'on_track',
      target: 'Target Dec 4',
      scope: 16,
      weekDone: 5,
      weekPoints: 14,
      unestimatedOpen: 2,
      overdue: 1,
      done: 12,
      url: link('/projects/workspace-switcher'),
    },
  ],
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
await add(
  'Weekly report',
  'weekly-portfolio',
  'Large workspace',
  weeklyEmail({
    ...report,
    projectTotal: 148,
    developer: {
      ...report.developer,
      openCount: 33,
      openPoints: 89,
      unestimated: {
        total: 4,
        rows: [
          ...report.developer.unestimated.rows,
          work(
            'ENG-201',
            'Audit the retention defaults',
            'Data retention rollout',
            null,
            'In review',
          ),
          work('ENG-205', 'Test expired workspace invitations', 'Identity migration', null, 'Todo'),
        ],
      },
    },
    projects: [
      {
        title: 'Data retention rollout',
        status: 'In progress',
        health: 'off_track',
        target: 'Past target Nov 24',
        scope: 65,
        weekDone: 0,
        weekPoints: 0,
        unestimatedOpen: 5,
        done: 27,
        overdue: 8,
        url: link('/projects/data-retention'),
      },
      {
        title: 'Identity migration',
        status: 'In progress',
        health: 'at_risk',
        target: 'Target Dec 2',
        scope: 38,
        weekDone: 0,
        weekPoints: 0,
        unestimatedOpen: 3,
        done: 23,
        overdue: 4,
        url: link('/projects/identity-migration'),
      },
      {
        title: 'Keyboard navigation',
        status: 'Planned',
        health: 'at_risk',
        target: 'Target Dec 11',
        scope: 10,
        weekDone: 4,
        weekPoints: 10,
        unestimatedOpen: 1,
        done: 4,
        overdue: 2,
        url: link('/projects/keyboard-navigation'),
      },
      {
        title: 'Workspace switcher',
        status: 'In progress',
        health: 'on_track',
        target: 'Target Dec 4',
        scope: 16,
        weekDone: 5,
        weekPoints: 14,
        unestimatedOpen: 2,
        done: 12,
        overdue: 1,
        url: link('/projects/workspace-switcher'),
      },
      {
        title: 'Workspace permissions and cross-team reporting',
        status: 'In progress',
        health: 'on_track',
        target: 'Target Dec 14',
        scope: 29,
        weekDone: 0,
        weekPoints: 0,
        unestimatedOpen: 1,
        done: 19,
        overdue: 0,
        url: link('/projects/workspace-permissions'),
      },
    ],
    upcoming: {
      total: 32,
      rows: [
        ...report.upcoming.rows,
        ...report.assigned.rows.map((row) => ({ ...row, due: 'Due Dec 4, 2026' })),
        ...report.overdue.rows.map((row) => ({
          ...row,
          identifier: 'ENG-194',
          title: 'Approve the cross-team release plan',
          due: 'Due Dec 5, 2026',
          url: link('/issue/ENG-194'),
        })),
      ],
    },
    overdue: { total: 1, rows: report.overdue.rows },
    assigned: { total: 0, rows: [] },
  }),
);
const empty = { total: 0, rows: [] };
await add(
  'Weekly report',
  'weekly-empty',
  'Quiet week',
  weeklyEmail({
    ...report,
    days: report.days.map((day) => ({ ...day, issues: 0, points: 0, personalPoints: 0 })),
    developer: {
      completed: empty,
      workedOn: empty,
      unestimated: empty,
      points: 0,
      previousPoints: 0,
      unestimatedCompleted: 0,
      openCount: 0,
      openPoints: 0,
    },
    sprints: [],
    projectTotal: 0,
    projects: [],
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
  resetPasswordEmail({
    email,
    url: `${base}/api/auth/reset-password/sample?callbackURL=%2Freset-password`,
  }),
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
    expiresAt: new Date('2026-12-14T09:45Z'),
  }),
);
const destinations = {
  issue_assigned: '/issue/ENG-142',
  issue_unassigned: '/issue/ENG-142',
  issue_priority_changed: '/issue/ENG-142',
  issue_status_changed: '/issue/ENG-142',
  comment_created: commentPath,
  comment_replied: commentPath,
  mention: commentPath,
  reaction: commentPath,
  subscription_activity: '/issue/ENG-142',
  document_changed: docPath,
  doc_access_requested: docPath,
  doc_access_granted: docPath,
  project_update: '/projects/workspace-switcher/activity',
  project_stale: '/projects/workspace-switcher',
  reminder_due: '/issue/ENG-142',
  triage_added: '/issue/ENG-142',
  member_joined: '/settings/members',
  invite_accepted: '/settings/members',
  pr_review_requested: pullPath,
  pr_comment: pullPath,
  pr_review_submitted: pullPath,
  pr_approved: pullPath,
  pr_merged: pullPath,
  pr_closed: '/pulls/019b1a70-de00-7000-8000-000000000047',
  pr_checks_failed: pullPath,
} satisfies Record<NotificationType, string>;
const actors = new Map([
  ['Jon', 'Jon Reyes'],
  ['Maya', actorName],
]);
const githubPull = 'https://github.com/northstar/web/pull/46';
const githubCheck = 'https://github.com/northstar/web/actions/runs/8400162/job/25090130';
const githubDestinations: Partial<Record<NotificationType, string>> = {
  pr_review_requested: githubPull,
  pr_comment: `${githubPull}#issuecomment-2406010`,
  pr_review_submitted: `${githubPull}#pullrequestreview-1600715`,
  pr_approved: `${githubPull}#pullrequestreview-1600716`,
  pr_merged: githubPull,
  pr_closed: 'https://github.com/northstar/web/pull/47',
  pr_checks_failed: githubCheck,
};
const templateOnly = new Set<NotificationType>([
  'reaction',
  'subscription_activity',
  'triage_added',
  'reminder_due',
  'invite_accepted',
  'member_joined',
]);
for (const type of NOTIFICATION_TYPES) {
  const [title, body] = events[type];
  await add(
    templateOnly.has(type)
      ? 'Event templates without an automatic trigger'
      : 'Activity notifications',
    type,
    NOTIFICATION_TYPE_LABELS[type],
    notificationEmail({
      type,
      occurredAt,
      actorName: actors.get(title.split(' ')[0] ?? '') ?? 'Orbit',
      title,
      body,
      issue: destinations[type].startsWith('/issue/') ? (report.upcoming.rows[0] ?? null) : null,
      url: link(destinations[type]),
      externalUrl: githubDestinations[type] ?? null,
      settingsUrl,
    }),
  );
}
await add(
  'Activity notifications',
  'document-discussion',
  'Reply on a document',
  notificationEmail({
    type: 'comment_replied',
    occurredAt,
    title: 'New reply on Release playbook',
    actorName: 'Jon Reyes',
    body: 'I checked the rollback section. Can we add **who owns the decision** before Thursday?',
    url: link(
      docCommentUrl('019b1a70-de00-7000-8000-000000000031', '019b1a70-de00-7000-8000-000000000044'),
    ),
    settingsUrl,
  }),
);
await add(
  'Activity notifications',
  'review-checks',
  'Failed checks on a release',
  notificationEmail({
    type: 'pr_checks_failed',
    occurredAt,
    actorName: 'GitHub',
    title: 'Checks failed on the release candidate',
    body: 'northstar/web#46 · Commit a10ed72\nFailed: Keyboard navigation, Mobile viewport (timed out)',
    url: link(pullPath),
    externalUrl: githubCheck,
    settingsUrl,
  }),
);
await add(
  'Additional templates',
  'accepted',
  'Invitation accepted',
  inviteAcceptedEmail({ settingsUrl, organizationName: workspace, memberName: 'Jon Reyes' }),
);
await add(
  'Additional templates',
  'assignment',
  'Issue assignment',
  issueAssignedEmail({ settingsUrl, ...issue, assignerName: actorName }),
);
await add(
  'Additional templates',
  'mention-template',
  'Mention excerpt',
  mentionEmail({ settingsUrl, actorName, context: 'ENG-142', excerpt, url: link(commentPath) }),
);
await add(
  'Additional templates',
  'comment-template',
  'Issue comment',
  commentEmail({ settingsUrl, ...issue, actorName, excerpt, url: link(commentPath) }),
);
await add(
  'Additional templates',
  'digest',
  'Activity digest',
  digestEmail({
    settingsUrl,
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
const groups = new Map<string, string[]>();
let theme = '';
for (const { id, label, group, content } of previews) {
  let html = content.html;
  for (const attachment of content.attachments ?? []) {
    html = html.replaceAll(
      `cid:${attachment.contentId}`,
      `data:${attachment.contentType};base64,${attachment.content}`,
    );
  }
  await writeFile(resolve(output, `${id}.html`), html);
  const { document } = parseHTML(html);
  const comments = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  for (let node = comments.nextNode(); node; node = comments.nextNode())
    node.parentNode?.removeChild(node);
  theme = document.querySelector('style')?.textContent ?? '';
  const cards = groups.get(group) ?? [];
  cards.push(
    `<article id="${id}"><h3>${label}</h3><div class="canvas">${document.body.innerHTML}</div></article>`,
  );
  groups.set(group, cards);
}
const groupId = (group: string) => group.toLowerCase().replaceAll(' ', '-');
const sections = [...groups]
  .map(
    ([group, cards]) =>
      `<section id="group-${groupId(group)}"><h2>${group} <small>${cards.length}</small></h2>${cards.join('')}</section>`,
  )
  .join('');
const navigation = [...groups.keys()]
  .map((group) => `<a href="#group-${groupId(group)}">${group}</a>`)
  .join('');
await writeFile(
  resolve(output, 'index.html'),
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orbit email previews</title><style id="email-theme">${theme}</style><style>
:root{color-scheme:light;--page:#f4f5f7;--ink:#1c1f27;--dim:#525965;--line:#d8dbe1;--accent:#4d57bd;--sheet:white}html[data-theme=dark]{color-scheme:dark;--page:#060607;--ink:#e4e4e6;--dim:#a0a4af;--line:#303136;--accent:#a2aaff;--sheet:#111214}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.catalog{max-width:880px;margin:auto;padding:24px clamp(14px,4vw,48px) 80px}.mast,.catalog nav{display:flex;align-items:center;flex-wrap:wrap;gap:10px 20px}.mast{justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:18px}.brand{font-size:17px;font-weight:650}.brand b{color:var(--accent)}.catalog button{color:var(--ink);font:inherit;background:var(--sheet);border:1px solid var(--line);border-radius:6px;padding:5px 12px;cursor:pointer}.intro h1{font-size:clamp(32px,5vw,48px);line-height:1.1;letter-spacing:-.04em;margin:36px 0 8px}.intro p,.catalog h2 small{color:var(--dim)}.catalog nav{margin:22px 0 40px}.catalog nav a{color:var(--accent)}.catalog section>h2{font-size:24px;letter-spacing:-.03em;border-bottom:1px solid var(--line);padding-bottom:8px;margin:36px 0 14px}.catalog h2 small{font-size:14px;font-weight:500}.catalog article{margin:0 auto 28px}.catalog article>h3{width:min(600px,100%);margin:20px auto 0;font-size:15px;color:var(--dim)}.catalog .canvas>table>tbody>tr>td{padding:12px 0!important}.catalog dialog{max-width:min(440px,80vw);border:1px solid var(--line);border-radius:10px;color:var(--ink);background:var(--sheet)}dialog::backdrop{background:#15152280}dialog code{display:block;overflow-wrap:anywhere;font-size:13px;padding:10px 0 18px}
</style></head><body><main class="catalog"><header class="mast"><span class="brand"><b>◉</b> Orbit</span><button id="theme" type="button">Dark theme</button></header><div class="intro"><h1>Email previews</h1><p>${previews.length} sample emails. Select an email link to inspect its destination.</p></div><nav aria-label="Email groups">${navigation}</nav>${sections}<dialog aria-labelledby="link-label"><form method="dialog"><h2 id="link-label">Sample destination</h2><p id="workspace-path"></p><code></code><button type="submit">Close</button></form></dialog></main><script>
const sheet=document.getElementById('email-theme'),source=sheet.textContent,control=document.getElementById('theme');
function setTheme(dark){document.documentElement.dataset.theme=dark?'dark':'light';sheet.textContent=source.replace('@media (prefers-color-scheme: dark)','@media '+(dark?'all':'not all'));control.textContent=dark?'Light theme':'Dark theme';}
setTheme(matchMedia('(prefers-color-scheme: dark)').matches);control.addEventListener('click',()=>setTheme(document.documentElement.dataset.theme!=='dark'));
const dialog=document.querySelector('dialog');document.addEventListener('click',event=>{const link=event.target.closest('article a');if(!link)return;event.preventDefault();const url=new URL(link.href);dialog.querySelector('code').textContent=url.href;dialog.querySelector('p').textContent=url.hostname==='github.com'?'Opens the GitHub source for this notification.':url.searchParams.has('next')?'Opens '+url.searchParams.get('next')+' in Northstar.':'This example uses a sample invitation or account token.';dialog.showModal();});
</script></body></html>`,
);
console.log(`Rendered ${previews.length} emails to ${output}`);
