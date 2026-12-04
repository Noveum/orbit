import { v7 as uuidv7 } from 'uuid';
import { SORT_ORDER_STEP } from '../constants/index.ts';

export * from './doc-anchor.ts';
export * from './email-configuration.ts';
export * from './email-domain.ts';
export * from './error-fields.ts';
export * from './highlight.ts';

export function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function issueIdentifier(prefix: string, number: number): string {
  return `${prefix}-${number}`;
}

export function parseIssueIdentifier(value: string): { prefix: string; number: number } | null {
  const match = /^([A-Za-z][A-Za-z0-9]{1,5})-(\d+)$/.exec(value.trim());
  if (!match) return null;
  const [, prefix, digits] = match;
  if (prefix === undefined || digits === undefined) return null;
  const number = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { prefix: prefix.toUpperCase(), number };
}

export function branchName(params: {
  username: string;
  identifier: string;
  title: string;
}): string {
  const user = slugify(params.username) || 'orbit';
  const title = slugify(params.title).slice(0, 48).replace(/-+$/, '');
  const id = params.identifier.toLowerCase();
  return title.length > 0 ? `${user}/${id}-${title}` : `${user}/${id}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface IssuePromptInput {
  readonly identifier: string;
  readonly title: string;
  readonly branch: string;
  readonly team?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly priority?: string | null | undefined;
  readonly assignee?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly description?: string | null | undefined;
  readonly url?: string | null | undefined;
}

export function issuePrompt(issue: IssuePromptInput): string {
  const lines = [`<issue identifier="${escapeXml(issue.identifier)}">`];
  lines.push(`<title>${escapeXml(issue.title)}</title>`);
  if (issue.team) lines.push(`<team name="${escapeXml(issue.team)}"/>`);
  if (issue.state) lines.push(`<state name="${escapeXml(issue.state)}"/>`);
  if (issue.priority) lines.push(`<priority name="${escapeXml(issue.priority)}"/>`);
  if (issue.assignee) lines.push(`<assignee name="${escapeXml(issue.assignee)}"/>`);
  for (const label of issue.labels ?? []) lines.push(`<label>${escapeXml(label)}</label>`);
  if (issue.project) lines.push(`<project name="${escapeXml(issue.project)}"/>`);
  if (issue.url) lines.push(`<url>${escapeXml(issue.url)}</url>`);
  const description = issue.description?.trim() ?? '';
  if (description.length > 0) {
    lines.push(`<description>\n${escapeXml(description)}\n</description>`);
  }
  lines.push('</issue>');

  return [
    `Work on Orbit issue ${issue.identifier}:`,
    '',
    `Suggested branch name: ${issue.branch}`,
    '',
    lines.join('\n'),
  ].join('\n');
}

export function sortOrderBetween(before: number | null, after: number | null): number {
  if (before === null && after === null) return SORT_ORDER_STEP;
  if (before === null && after !== null) return after - SORT_ORDER_STEP;
  if (before !== null && after === null) return before + SORT_ORDER_STEP;
  if (before !== null && after !== null) return (before + after) / 2;
  return SORT_ORDER_STEP;
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '?';
  const second = parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '';
  return `${first}${second}`.toUpperCase();
}

export function extractMentions(markdown: string): string[] {
  const found = new Set<string>();
  const pattern = /(?:^|[\s(])@([a-z0-9][a-z0-9._-]{1,38})/gi;
  let match = pattern.exec(markdown);
  while (match !== null) {
    const handle = match[1];
    if (handle !== undefined) found.add(handle.toLowerCase());
    match = pattern.exec(markdown);
  }
  return [...found];
}

export function commentAnchorId(commentId: string): string {
  return `comment-${commentId}`;
}

export function docCommentAnchorId(commentId: string): string {
  return `doc-comment-${commentId}`;
}

export function workspaceEmailUrl(appUrl: string, workspace: string, destination: string): string {
  const target = new URL(destination, appUrl);
  if (target.origin !== new URL(appUrl).origin) return target.href;
  const link = new URL(`/open/${encodeURIComponent(workspace)}`, appUrl);
  link.searchParams.set('next', target.pathname + target.search + target.hash);
  return link.href;
}

export function issueUrl(identifier: string): string {
  return `/issue/${identifier}`;
}

export function issueCommentUrl(identifier: string, commentId: string): string {
  return `${issueUrl(identifier)}#${commentAnchorId(commentId)}`;
}

export function docUrl(docId: string): string {
  return `/docs/${docId}`;
}

export function docCommentUrl(docId: string, commentId: string): string {
  return `${docUrl(docId)}#${docCommentAnchorId(commentId)}`;
}

export function extractIssueIdentifiers(text: string): string[] {
  const found = new Set<string>();
  const pattern = /\b([A-Z][A-Z0-9]{1,5}-\d+)\b/g;
  let match = pattern.exec(text.toUpperCase());
  while (match !== null) {
    const id = match[1];
    if (id !== undefined) found.add(id);
    match = pattern.exec(text.toUpperCase());
  }
  return [...found];
}

const LINKING_KEYWORDS = [
  'close',
  'closes',
  'closed',
  'fix',
  'fixes',
  'fixed',
  'resolve',
  'resolves',
  'resolved',
  'ref',
  'refs',
  'part of',
  'relates to',
  'related to',
];

const IDENTIFIER_SOURCE = '[A-Z][A-Z0-9]{1,5}-\\d+';

export function withoutNonProse(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
}

export function declaredIssueIdentifiers(text: string): string[] {
  const prose = withoutNonProse(text).toUpperCase();
  const keywords = LINKING_KEYWORDS.map((word) => word.toUpperCase().replace(' ', '\\s+')).join(
    '|',
  );
  const pattern = new RegExp(
    `\\b(?:${keywords})\\b[\\s:#]*((?:${IDENTIFIER_SOURCE})(?:\\s*,\\s*${IDENTIFIER_SOURCE})*)`,
    'g',
  );
  const found = new Set<string>();
  let match = pattern.exec(prose);
  while (match !== null) {
    for (const id of extractIssueIdentifiers(match[1] ?? '')) found.add(id);
    match = pattern.exec(prose);
  }
  return [...found];
}

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = units[unitIndex] ?? 'KB';
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export function groupBy<T, K extends string>(
  items: readonly T[],
  key: (item: T) => K,
): Map<K, T[]> {
  const result = new Map<K, T[]>();
  for (const item of items) {
    const group = key(item);
    const bucket = result.get(group);
    if (bucket === undefined) result.set(group, [item]);
    else bucket.push(item);
  }
  return result;
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new RangeError('chunk size must be positive');
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export function relativeTime(from: Date, now: Date = new Date()): string {
  const seconds = Math.round((now.getTime() - from.getTime()) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(days / 365)}y ago`;
}

export function assertNever(value: never, message = 'Unexpected value'): never {
  throw new Error(`${message}: ${JSON.stringify(value)}`);
}

export function randomUUIDv7(at?: Date): string {
  return at === undefined ? uuidv7() : uuidv7({ msecs: at.getTime() });
}

export function sprintActualPace(
  burn: readonly {
    workingDay: number | null;
    future: boolean;
    available: boolean;
    completed: number;
  }[],
): number | null {
  const current = burn.findLast((day) => !day.future && day.available && day.workingDay !== null);
  if (current?.workingDay == null) return null;
  return current.completed / Math.max(1, current.workingDay);
}

export function sprintLabel(sprint: { readonly name: string; readonly number: number }): string {
  const named = sprint.name.trim();
  return named.length > 0 ? named : `Sprint ${sprint.number}`;
}

export function shiftCalendarDate(
  value: string | Date | null | undefined,
  days: number,
): string | null {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parts = raw.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (Number.isNaN(year) || Number.isNaN(month) || Number.isNaN(day)) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
