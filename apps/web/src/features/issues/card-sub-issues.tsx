'use client';

import { permissionsFor } from '@orbit/shared/policy';
import type { IssueActor } from '@orbit/shared/validators';
import { ChevronRight, Plus } from 'lucide-react';
import { type FormEvent, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input.tsx';
import { isCompleted } from '@/features/filters/display-filter.ts';
import { cn } from '@/lib/cn.ts';
import { revealOnCardHover, rowHover, tabHover } from '@/lib/interaction.ts';
import { resolveIssueActor } from '@/lib/query/issue-actors.ts';
import type { Issue, Member, WorkflowState } from '@/lib/query/schemas.ts';
import { useCreateIssue } from '@/lib/query/use-issues.ts';
import { AssigneeControl, StatusControl } from './card-controls.tsx';
import { IssueActorDisplay } from './issue-actor.tsx';
import { IssueLink } from './issue-link.tsx';
import { openFirst } from './issue-tree.ts';
import { SubIssueGlyph } from './sub-issue-glyph.tsx';
import { subIssueDraft } from './sub-issues.tsx';
import { useWorkspace } from './workspace-provider.tsx';

const COLLAPSED_ROWS = 5;
const STACKED_ASSIGNEES = 3;

interface SubIssueEntry {
  readonly issue: Issue;
  readonly state: WorkflowState | undefined;
  readonly assignee: Member | undefined;
  readonly closed: boolean;
}

export interface CardSubIssuesProps {
  readonly parent: Issue;
  readonly subIssues: readonly Issue[];
  readonly collapsed: boolean;
  readonly readOnly: boolean;
  readonly onToggle: ((issueId: string) => void) | undefined;
  readonly onOpen: ((issueId: string) => void) | undefined;
}

export function CardSubIssues({
  parent,
  subIssues,
  collapsed,
  readOnly,
  onToggle,
  onOpen,
}: CardSubIssuesProps) {
  const { stateById, memberById, role } = useWorkspace();
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const permissions = permissionsFor(role);
  const editable = !readOnly && permissions.includes('issue:update');
  const statusEditable = !readOnly && permissions.includes('issue:status:update');
  const creatable = !readOnly && permissions.includes('issue:create');

  const entries = useMemo(() => {
    return openFirst(subIssues, stateById).map(
      (issue): SubIssueEntry => ({
        issue,
        state: stateById.get(issue.stateId),
        assignee: memberById.get(issue.assigneeUserId ?? issue.assigneeId ?? ''),
        closed: isCompleted(issue, stateById),
      }),
    );
  }, [subIssues, stateById, memberById]);

  const closedCount = entries.filter((entry) => entry.closed).length;
  const shown = showAll ? entries : entries.slice(0, COLLAPSED_ROWS);
  const overflow = entries.length - COLLAPSED_ROWS;
  if (entries.length === 0) return null;

  return (
    <section
      aria-label={`Sub-issues of ${parent.identifier}`}
      data-testid={`card-sub-issues-${parent.identifier}`}
      className="group/card relative z-10 flex flex-col gap-0.5 border-border border-t pt-1.5"
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`Sub-issues, ${closedCount} of ${entries.length} closed`}
          onClick={() => onToggle?.(parent.id)}
          className={cn(
            '-ml-0.5 flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-0.5 py-0.5 text-2xs text-muted',
            tabHover,
          )}
        >
          <ChevronRight
            className={cn('size-3 shrink-0', !collapsed && 'rotate-90')}
            aria-hidden="true"
          />
          <SubIssueGlyph />
          <span className="shrink-0 font-medium text-text">Sub-issues</span>
          <span data-numeric className="shrink-0">
            {closedCount}/{entries.length}
          </span>
          <StatusBar entries={entries} />
        </button>
        {collapsed ? <AssigneeStack entries={entries} /> : null}
        {creatable ? (
          <button
            type="button"
            aria-label={`Add a sub-issue to ${parent.identifier}`}
            onClick={() => {
              if (collapsed) onToggle?.(parent.id);
              setAdding((open) => collapsed || !open);
            }}
            className={cn('rounded-sm p-0.5 text-faint hover:text-text', revealOnCardHover)}
          >
            <Plus className="size-3" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {collapsed ? null : (
        <>
          <ul className="flex flex-col">
            {shown.map((entry) => (
              <SubIssueRow
                key={entry.issue.id}
                entry={entry}
                editable={editable}
                statusEditable={statusEditable}
                onOpen={onOpen}
              />
            ))}
          </ul>
          {overflow > 0 ? (
            <button
              type="button"
              onClick={() => setShowAll((current) => !current)}
              className={cn('self-start rounded-sm px-1 py-0.5 text-2xs text-faint', tabHover)}
            >
              {showAll ? 'Show less' : `Show ${overflow} more`}
            </button>
          ) : null}
          {adding && creatable ? (
            <AddSubIssue parent={parent} onClose={() => setAdding(false)} />
          ) : null}
        </>
      )}
    </section>
  );
}

function StatusBar({ entries }: { readonly entries: readonly SubIssueEntry[] }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-1 min-w-0 flex-1 gap-px overflow-hidden rounded-full"
    >
      {[...entries].reverse().map(({ issue, state, closed }) => (
        <span
          key={issue.id}
          className={cn('flex-1 bg-surface-3', !closed && 'opacity-50')}
          style={state === undefined ? undefined : { backgroundColor: state.color }}
        />
      ))}
    </span>
  );
}

function AssigneeStack({ entries }: { readonly entries: readonly SubIssueEntry[] }) {
  const actors = new Map<string, IssueActor>();
  for (const { issue, assignee } of entries) {
    const actor = resolveIssueActor(issue, 'assignee', assignee);
    if (actor !== null) actors.set(`${actor.type}:${actor.id}`, actor);
  }
  const hidden = actors.size - STACKED_ASSIGNEES;
  if (actors.size === 0) return null;
  return (
    <span className="-space-x-1 flex shrink-0 items-center">
      {[...actors].slice(0, STACKED_ASSIGNEES).map(([key, actor]) => (
        <IssueActorDisplay key={key} actor={actor} />
      ))}
      {hidden > 0 ? <span className="pl-1.5 text-2xs text-faint">+{hidden}</span> : null}
    </span>
  );
}

function SubIssueRow({
  entry: { issue, state, assignee, closed },
  editable,
  statusEditable,
  onOpen,
}: {
  readonly entry: SubIssueEntry;
  readonly editable: boolean;
  readonly statusEditable: boolean;
  readonly onOpen: ((issueId: string) => void) | undefined;
}) {
  return (
    <li
      data-testid={`card-sub-issue-${issue.identifier}`}
      className={cn('-mx-1 flex items-center gap-1.5 rounded-sm px-1 py-1', rowHover)}
    >
      <StatusControl
        issue={issue}
        state={state}
        disabled={!statusEditable}
        testIdPrefix="card-sub-issue"
      />
      <span
        className="min-w-0 flex-1 truncate text-xs"
        title={`${issue.identifier} ${issue.title}`}
      >
        <IssueLink
          identifier={issue.identifier}
          onPlainClick={onOpen === undefined ? undefined : () => onOpen(issue.id)}
          draggable={false}
          className={cn('hover:text-accent', closed ? 'text-faint line-through' : 'text-text')}
        >
          {issue.title}
        </IssueLink>
      </span>
      {editable ? (
        <AssigneeControl
          issue={issue}
          assignee={assignee}
          size="xs"
          testIdPrefix="card-sub-issue"
        />
      ) : (
        <IssueActorDisplay actor={resolveIssueActor(issue, 'assignee', assignee)} />
      )}
    </li>
  );
}

function AddSubIssue({
  parent,
  onClose,
}: {
  readonly parent: Issue;
  readonly onClose: () => void;
}) {
  const create = useCreateIssue(parent.teamId);
  const [title, setTitle] = useState('');

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (trimmed.length === 0 || create.isPending) return;
    create.mutate(subIssueDraft(parent, trimmed), { onSuccess: () => setTitle('') });
  };

  return (
    <form onSubmit={submit} className="pt-1">
      <Input
        autoFocus
        value={title}
        readOnly={create.isPending}
        aria-label={`New sub-issue of ${parent.identifier}`}
        placeholder="Sub-issue title, then Enter"
        className="h-7 px-2 text-xs"
        onChange={(event) => setTitle(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose();
        }}
      />
    </form>
  );
}
