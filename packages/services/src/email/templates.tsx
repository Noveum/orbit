import { NOTIFICATION_TYPE_LABELS, type NotificationType } from '@orbit/shared/constants';
import { Link, Section, Text } from '@react-email/components';
import { render } from '@react-email/render';
import { summarize } from '../markdown/index.ts';
import { type EmailIssue, IssueSummary } from './issue-summary.tsx';
import {
  ActionButton,
  cardStyle,
  Fields,
  Layout,
  LinkLine,
  mono,
  mutedStyle,
  Panel,
  palette,
  paragraphStyle,
  signed,
} from './layout.tsx';
import type { EmailMessage } from './transports.ts';

export interface EmailContent {
  readonly attachments?: EmailMessage['attachments'];
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface SignInCodeProps {
  readonly code: string;
  readonly email: string;
}

export interface ResetPasswordProps {
  readonly url: string;
  readonly email: string;
}

export interface InviteProps {
  readonly organizationName: string;
  readonly inviterName: string;
  readonly role: string;
  readonly acceptUrl: string;
  readonly expiresAt?: Date;
}

interface SubscriptionProps {
  readonly settingsUrl?: string;
}

const subscriptionLabel = 'Manage or unsubscribe from notification emails';

function subscriptionFooter(url: string | undefined) {
  if (!url) return undefined;
  return (
    <Link className="link" style={{ color: palette.accent }} href={url}>
      {subscriptionLabel}
    </Link>
  );
}

function subscriptionText(url: string | undefined) {
  return url ? `\n\n${subscriptionLabel}\n${url}` : '';
}

export interface InviteAcceptedProps extends SubscriptionProps {
  readonly organizationName: string;
  readonly memberName: string;
}

export interface IssueAssignedProps extends SubscriptionProps {
  readonly issueIdentifier: string;
  readonly issueTitle: string;
  readonly assignerName: string;
  readonly url: string;
}

export interface MentionProps extends SubscriptionProps {
  readonly actorName: string;
  readonly context: string;
  readonly excerpt: string;
  readonly url: string;
}

export interface CommentProps extends SubscriptionProps {
  readonly actorName: string;
  readonly issueIdentifier: string;
  readonly issueTitle: string;
  readonly excerpt: string;
  readonly url: string;
}

export interface DigestItem {
  readonly title: string;
  readonly url: string;
  readonly meta?: string;
}

export interface DigestSection {
  readonly title: string;
  readonly items: readonly DigestItem[];
}

export interface DigestProps extends SubscriptionProps {
  readonly organizationName: string;
  readonly period: string;
  readonly sections: readonly DigestSection[];
}

const sectionTitleStyle = {
  color: palette.text,
  fontSize: '13px',
  fontWeight: 700,
  letterSpacing: '0.06em',
  margin: '20px 0 8px',
  textTransform: 'uppercase' as const,
};

function Excerpt({ text }: { readonly text: string }) {
  return (
    <Section className="tint" style={cardStyle}>
      <Text className="ink" style={{ ...paragraphStyle, margin: '0' }}>
        {text}
      </Text>
    </Section>
  );
}

export async function signInCodeEmail(props: SignInCodeProps): Promise<EmailContent> {
  const subject = 'Your Orbit sign in code';
  const html = await render(
    <Layout
      category="Account access"
      preview={`${props.code} is your Orbit sign in code`}
      heading="Sign in to Orbit"
      footer={`This code was requested for ${props.email}. It expires in five minutes and can be used once.`}
    >
      <Text className="ink" style={paragraphStyle}>
        Enter this code to sign in. No password needed.
      </Text>
      <Text
        className="tint link"
        style={{
          ...cardStyle,
          color: palette.accent,
          fontFamily: mono,
          fontSize: '28px',
          fontWeight: 700,
          letterSpacing: '0.2em',
          textAlign: 'center',
        }}
      >
        {props.code}
      </Text>
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [
        'Sign in to Orbit',
        '',
        `Use this code to sign in as ${props.email}:`,
        props.code,
        '',
        'The code expires in five minutes and can be used once.',
      ].join('\n'),
    ),
  };
}

export async function resetPasswordEmail(props: ResetPasswordProps): Promise<EmailContent> {
  const subject = 'Reset your Orbit password';
  const html = await render(
    <Layout
      category="Account security"
      preview="Reset your Orbit password"
      heading="Reset your password"
      footer={`This reset was requested for ${props.email}. It expires shortly and can be used once. If you did not ask for it, ignore this email.`}
    >
      <Text className="ink" style={paragraphStyle}>
        Click the button below to choose a new password.
      </Text>
      <ActionButton href={props.url}>Reset password</ActionButton>
      <LinkLine url={props.url} />
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [
        'Reset your Orbit password',
        '',
        `Use this link to reset the password for ${props.email}:`,
        props.url,
        '',
        'The link expires shortly and can be used once. If you did not ask for it, ignore this email.',
      ].join('\n'),
    ),
  };
}

export async function inviteEmail(props: InviteProps): Promise<EmailContent> {
  const subject = `${props.inviterName} invited you to ${props.organizationName} on Orbit`;
  const expires = props.expiresAt?.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
  const expiration = expires ? `This invitation expires ${expires}.` : null;
  const html = await render(
    <Layout
      category="Workspace invitation"
      footer={expiration ?? 'This invitation was sent by a member of the workspace.'}
      preview={subject}
      heading={`Join ${props.organizationName}`}
    >
      <Text className="ink" style={paragraphStyle}>
        {props.inviterName} invited you to join their workspace on Orbit.
      </Text>
      <Panel>
        <Fields
          items={[
            { label: 'Workspace', value: props.organizationName },
            { label: 'Access role', value: props.role },
          ]}
        />
      </Panel>
      <ActionButton href={props.acceptUrl}>Accept invitation</ActionButton>
      <LinkLine url={props.acceptUrl} />
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [
        `${props.inviterName} invited you to join ${props.organizationName} on Orbit as a ${props.role}.`,
        '',
        'Accept the invitation:',
        props.acceptUrl,
        ...(expiration ? ['', expiration] : []),
      ].join('\n'),
    ),
  };
}

export async function inviteAcceptedEmail(props: InviteAcceptedProps): Promise<EmailContent> {
  const subject = `${props.memberName} joined ${props.organizationName}`;
  const html = await render(
    <Layout
      footer={subscriptionFooter(props.settingsUrl)}
      category="Workspace membership"
      preview={subject}
      heading={subject}
    >
      <Text className="ink" style={paragraphStyle}>
        {props.memberName} accepted your invitation and is now a member of {props.organizationName}.
      </Text>
      <Text className="muted" style={mutedStyle}>
        Say hello and point them at their first issue.
      </Text>
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      `${props.memberName} accepted your invitation and is now a member of ${props.organizationName}.${subscriptionText(props.settingsUrl)}`,
    ),
  };
}

export async function issueAssignedEmail(props: IssueAssignedProps): Promise<EmailContent> {
  const subject = `${props.issueIdentifier} ${props.issueTitle}`;
  const html = await render(
    <Layout
      footer={subscriptionFooter(props.settingsUrl)}
      category="Issue assignment"
      preview={`${props.assignerName} assigned ${props.issueIdentifier} to you`}
      heading={subject}
    >
      <Text className="ink" style={paragraphStyle}>
        {props.assignerName} assigned this issue to you.
      </Text>
      <ActionButton href={props.url}>Open {props.issueIdentifier}</ActionButton>
      <LinkLine url={props.url} />
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [
        `${props.assignerName} assigned ${props.issueIdentifier} to you.`,
        props.issueTitle,
        '',
        props.url,
      ].join('\n') + subscriptionText(props.settingsUrl),
    ),
  };
}

export async function mentionEmail(props: MentionProps): Promise<EmailContent> {
  const subject = `${props.actorName} mentioned you in ${props.context}`;
  const html = await render(
    <Layout
      footer={subscriptionFooter(props.settingsUrl)}
      category="Mention"
      preview={subject}
      heading={subject}
    >
      <Excerpt text={props.excerpt} />
      <ActionButton href={props.url}>Open in Orbit</ActionButton>
      <LinkLine url={props.url} />
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [subject, '', props.excerpt, '', props.url].join('\n') + subscriptionText(props.settingsUrl),
    ),
  };
}

export async function commentEmail(props: CommentProps): Promise<EmailContent> {
  const subject = `${props.actorName} commented on ${props.issueIdentifier}`;
  const html = await render(
    <Layout
      footer={subscriptionFooter(props.settingsUrl)}
      category="Comment"
      preview={subject}
      heading={`${props.issueIdentifier} ${props.issueTitle}`}
    >
      <Text className="ink" style={paragraphStyle}>
        {props.actorName} left a comment.
      </Text>
      <Excerpt text={props.excerpt} />
      <ActionButton href={props.url}>Reply in Orbit</ActionButton>
      <LinkLine url={props.url} />
    </Layout>,
  );
  return {
    subject,
    html,
    text: signed(
      [
        `${props.actorName} commented on ${props.issueIdentifier} ${props.issueTitle}`,
        '',
        props.excerpt,
        '',
        props.url,
      ].join('\n') + subscriptionText(props.settingsUrl),
    ),
  };
}

export async function digestEmail(props: DigestProps): Promise<EmailContent> {
  const subject = `${props.organizationName} digest: ${props.period}`;
  const html = await render(
    <Layout
      category="Digest"
      preview={subject}
      heading={subject}
      footer={subscriptionFooter(props.settingsUrl) ?? 'Turn digests off in notification settings.'}
    >
      {props.sections.map((section) => (
        <Section key={section.title}>
          <Text className="ink" style={sectionTitleStyle}>
            {section.title}
          </Text>
          {section.items.map((item) => (
            <Text key={item.url} style={{ ...paragraphStyle, margin: '0 0 8px' }}>
              <Link className="link" href={item.url} style={{ color: palette.accent }}>
                {item.title}
              </Link>
              {item.meta === undefined ? null : (
                <span className="muted" style={{ color: palette.muted }}>
                  {' '}
                  {item.meta}
                </span>
              )}
            </Text>
          ))}
        </Section>
      ))}
    </Layout>,
  );
  const lines = [subject, ''];
  for (const section of props.sections) {
    lines.push(section.title.toUpperCase());
    for (const item of section.items) {
      lines.push(`- ${item.title}${item.meta === undefined ? '' : ` (${item.meta})`}`);
      lines.push(`  ${item.url}`);
    }
    lines.push('');
  }
  return {
    subject,
    html,
    text: signed(lines.join('\n').trim() + subscriptionText(props.settingsUrl)),
  };
}

const eventTones = new Map<string, 'success' | 'warning' | 'danger'>([
  ['pr_checks_failed', 'danger'],
  ['reminder_due', 'warning'],
  ['project_stale', 'warning'],
  ['pr_approved', 'success'],
  ['pr_merged', 'success'],
  ['doc_access_granted', 'success'],
  ['invite_accepted', 'success'],
]);

const conversationActions = new Map([
  ['comment_created', 'Open discussion'],
  ['comment_replied', 'View reply'],
  ['mention', 'View mention'],
  ['pr_comment', 'Open pull request discussion'],
]);

const eventActions = new Map([
  ['issue_assigned', 'View assignment'],
  ['issue_priority_changed', 'View issue'],
  ['doc_access_requested', 'Review access request'],
  ['doc_access_granted', 'Open document'],
  ['pr_review_requested', 'Review pull request'],
  ['pr_checks_failed', 'View failing checks'],
  ['pr_review_submitted', 'Read review'],
  ['pr_approved', 'View approval'],
  ['pr_merged', 'View merged pull request'],
  ['pr_closed', 'View closed pull request'],
  ['project_update', 'Read project update'],
  ['project_stale', 'Open project'],
]);

function ConversationExcerpt({ actor, text }: { actor?: string | undefined; text: string }) {
  return (
    <Section
      className="panel"
      style={{
        backgroundColor: palette.panel,
        borderRadius: '6px',
        borderLeft: `3px solid ${palette.accent}`,
        padding: '14px',
        margin: '0 0 20px',
      }}
    >
      {actor && (
        <Text className="muted" style={{ ...mutedStyle, fontWeight: 600, margin: '0 0 5px' }}>
          {actor}
        </Text>
      )}
      <Text className="ink" style={{ ...paragraphStyle, margin: 0 }}>
        {text}
      </Text>
    </Section>
  );
}

export async function notificationEmail(event: {
  readonly settingsUrl: string;
  readonly actorName?: string;
  readonly occurredAt?: Date | null;
  readonly issue?: EmailIssue | null;
  readonly title: string;
  readonly body: string;
  readonly type: string;
  readonly url: string;
  readonly externalUrl?: string | null;
}): Promise<EmailContent> {
  const category = Object.hasOwn(NOTIFICATION_TYPE_LABELS, event.type)
    ? NOTIFICATION_TYPE_LABELS[event.type as NotificationType]
    : 'Workspace activity';
  const conversationAction = conversationActions.get(event.type);
  const sourceUrl = event.externalUrl && event.externalUrl !== event.url ? event.externalUrl : null;
  const action =
    conversationAction ??
    eventActions.get(event.type) ??
    (sourceUrl ? 'View source' : 'Open in Orbit');
  const body = conversationAction ? summarize(event.body.slice(0, 4000), 520) : event.body;
  const time = event.occurredAt?.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
  const byline = [event.actorName, time].filter(Boolean).join(' · ');
  const html = await render(
    <Layout
      category={category}
      tone={eventTones.get(event.type) ?? 'muted'}
      heading={event.title}
      preview={body.slice(0, 140) || event.title}
      footer={subscriptionFooter(event.settingsUrl)}
    >
      {body && conversationAction && <ConversationExcerpt actor={byline} text={body} />}
      {byline && !(body && conversationAction) && (
        <Text className="muted" style={{ ...mutedStyle, margin: '0 0 12px' }}>
          {byline}
        </Text>
      )}
      {body && !conversationAction && body !== event.issue?.title && (
        <Section className="tint" style={cardStyle}>
          <Text className="ink" style={{ ...paragraphStyle, margin: 0, whiteSpace: 'pre-wrap' }}>
            {body}
          </Text>
        </Section>
      )}
      {event.issue && <IssueSummary row={event.issue} />}
      <ActionButton href={sourceUrl ?? event.url}>{action}</ActionButton>
      {sourceUrl && (
        <Text style={paragraphStyle}>
          <Link className="link" href={event.url} style={{ color: palette.accent }}>
            Open in Orbit
          </Link>
        </Text>
      )}
    </Layout>,
  );
  return {
    subject: event.title,
    html,
    text: signed(
      [
        event.title,
        byline,
        body,
        ...(event.issue
          ? [
              `${event.issue.identifier} ${event.issue.title}`,
              event.issue.description,
              event.issue.due,
              [event.issue.state, event.issue.priority, event.issue.estimate].join(' · '),
              event.issue.project,
              `Updated ${event.issue.updated}`,
            ]
          : []),
        ...(sourceUrl ? [`${action}: ${sourceUrl}`, `Open in Orbit: ${event.url}`] : [event.url]),
        subscriptionLabel,
        event.settingsUrl,
      ]
        .filter(Boolean)
        .join('\n\n'),
    ),
  };
}
