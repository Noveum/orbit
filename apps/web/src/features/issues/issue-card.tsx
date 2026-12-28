'use client';

import type { DisplayProperty } from '@orbit/shared/filters';
import { DEFAULT_DISPLAY_PROPERTIES } from '@orbit/shared/filters';
import { permissionsFor } from '@orbit/shared/policy';
import { CornerDownRight } from 'lucide-react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useWorkspace } from '@/features/issues/workspace-provider.tsx';
import { cn } from '@/lib/cn.ts';
import { revealOnCardHover } from '@/lib/interaction.ts';
import { resolveIssueActor } from '@/lib/query/issue-actors.ts';
import type { Issue, Label, Member, WorkflowState } from '@/lib/query/schemas.ts';
import { usePrefetchIssueDetail } from '@/lib/query/use-issues.ts';
import { AssigneeControl, PriorityControl, StatusControl } from './card-controls.tsx';
import { CardSubIssues } from './card-sub-issues.tsx';
import { IssueActionsMenu } from './issue-actions.tsx';
import { IssueActorDisplay } from './issue-actor.tsx';
import { IssueLink } from './issue-link.tsx';
import { MetaChip, MetaDate } from './issue-meta.tsx';
import { ReviewerAvatars } from './reviewer-avatars.tsx';

export interface IssueCardProps {
  readonly issue: Issue;
  readonly labels: readonly Label[];
  readonly assignee: Member | undefined;
  readonly reviewers?: readonly Member[];
  readonly state?: WorkflowState | undefined;
  readonly creator?: Member | undefined;
  readonly project?: { readonly name: string; readonly color: string } | undefined;
  readonly cycle?: { readonly name: string } | undefined;
  readonly parent?: Issue | undefined;
  readonly subIssues?: readonly Issue[];
  readonly subIssuesCollapsed?: boolean;
  readonly onToggleSubIssues?: (issueId: string) => void;
  readonly dragging?: boolean;
  readonly properties?: readonly DisplayProperty[];
  readonly className?: string;
  readonly onOpen?: (issueId: string) => void;
}

function stopControlPointerDown(event: ReactPointerEvent<HTMLElement>) {
  const target = event.target;
  if (
    target instanceof Element &&
    target.closest('button, input, select, textarea, [role="button"], [role="menuitem"]') !== null
  ) {
    event.stopPropagation();
  }
}

export function IssueCard({
  issue,
  labels,
  assignee,
  reviewers = [],
  state,
  creator,
  project,
  cycle,
  parent,
  subIssues = [],
  subIssuesCollapsed = false,
  onToggleSubIssues,
  dragging = false,
  properties = DEFAULT_DISPLAY_PROPERTIES,
  className,
  onOpen,
}: IssueCardProps) {
  const shows = (property: DisplayProperty) => properties.includes(property);
  const prefetch = usePrefetchIssueDetail();
  const restricted = issue.canOpen === false;
  const { role } = useWorkspace();
  const editable = permissionsFor(role).includes('issue:update');
  const statusEditable = permissionsFor(role).includes('issue:status:update');
  const warm = () => {
    if (!restricted) prefetch(issue.identifier);
  };
  const warmUnlessDragging = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.buttons === 0) warm();
  };

  return (
    <article
      onPointerEnter={warmUnlessDragging}
      onPointerDown={stopControlPointerDown}
      onFocusCapture={warm}
      data-testid={`issue-card-${issue.identifier}`}
      className={cn(
        'group/card relative flex select-none flex-col gap-2 rounded-lg border border-border bg-surface p-2.5',
        'transition-[transform,box-shadow,opacity,background-color,border-color] ease-[var(--ease-standard)] motion-reduce:transition-none',
        'duration-[var(--duration-instant)] hover:duration-[var(--duration-base)]',
        'hover:border-border-strong hover:bg-surface-2',
        dragging && 'cursor-grabbing border-border-strong shadow-pop',
        className,
      )}
    >
      <div className="flex items-center gap-2 text-2xs text-faint">
        {shows('priority') ? (
          <PriorityControl issue={issue} disabled={dragging || restricted || !editable} />
        ) : null}
        {shows('status') ? (
          <StatusControl
            issue={issue}
            state={state}
            disabled={dragging || restricted || !statusEditable}
          />
        ) : null}
        {shows('identifier') ? (
          <span data-numeric className="truncate whitespace-nowrap font-medium">
            {issue.identifier}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          {shows('estimate') && issue.estimate !== null ? (
            <span data-numeric className="rounded-sm bg-surface-2 px-1 py-px text-2xs text-muted">
              {issue.estimate}
            </span>
          ) : null}
          {dragging || restricted ? null : (
            <IssueActionsMenu issue={issue} className={revealOnCardHover} />
          )}
        </span>
      </div>

      <CardParentLink issue={issue} parent={parent} properties={properties} onOpen={onOpen} />

      {restricted ? (
        <span className="line-clamp-3 text-dense text-text leading-snug">{issue.title}</span>
      ) : (
        <IssueLink
          identifier={issue.identifier}
          onPlainClick={onOpen === undefined ? undefined : () => onOpen(issue.id)}
          draggable={false}
          className="line-clamp-3 text-dense text-text leading-snug after:absolute after:inset-0 hover:text-accent"
        >
          {issue.title}
        </IssueLink>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {shows('labels') ? <CardLabels labels={labels} /> : null}
        <CardMeta
          issue={issue}
          creator={creator}
          project={project}
          cycle={cycle}
          properties={properties}
        />
        <ReviewerAvatars reviewers={reviewers} size="sm" />
        {shows('assignee') ? (
          <CardAssigneeSlot
            issue={issue}
            assignee={assignee}
            dragging={dragging || restricted || !editable}
          />
        ) : null}
      </div>

      {shows('subIssues') ? (
        <CardSubIssues
          parent={issue}
          subIssues={subIssues}
          collapsed={subIssuesCollapsed}
          readOnly={dragging || restricted}
          onToggle={onToggleSubIssues}
          onOpen={onOpen}
        />
      ) : null}
    </article>
  );
}

function CardParentLink({
  issue,
  parent,
  properties,
  onOpen,
}: {
  readonly issue: Issue;
  readonly parent: Issue | undefined;
  readonly properties: readonly DisplayProperty[];
  readonly onOpen: ((issueId: string) => void) | undefined;
}) {
  if (!properties.includes('subIssues') || parent === undefined || parent.canOpen === false) {
    return null;
  }
  return (
    <IssueLink
      identifier={parent.identifier}
      label={`Parent issue ${parent.identifier}: ${parent.title}`}
      onPlainClick={onOpen === undefined ? undefined : () => onOpen(parent.id)}
      draggable={false}
      testId={`card-parent-${issue.identifier}`}
      className="relative z-10 -mb-1 flex max-w-full items-center gap-1 self-start text-2xs text-faint hover:text-text"
    >
      <CornerDownRight className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{parent.title}</span>
    </IssueLink>
  );
}

function CardLabels({ labels }: { labels: readonly Label[] }) {
  return (
    <>
      {labels.slice(0, 3).map((label) => (
        <span
          key={label.id}
          className="flex items-center gap-1 rounded-sm border border-border px-1 py-px text-2xs text-muted"
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: label.color }}
            aria-hidden="true"
          />
          {label.name}
        </span>
      ))}
    </>
  );
}

function CardAssigneeSlot({
  issue,
  assignee,
  dragging,
}: {
  issue: Issue;
  assignee: Member | undefined;
  dragging: boolean;
}) {
  if (dragging) {
    return (
      <span className="ml-auto">
        <IssueActorDisplay actor={resolveIssueActor(issue, 'assignee', assignee)} size="sm" />
      </span>
    );
  }
  return <AssigneeControl issue={issue} assignee={assignee} />;
}

interface CardMetaProps {
  readonly issue: Issue;
  readonly creator: Member | undefined;
  readonly project: { readonly name: string; readonly color: string } | undefined;
  readonly cycle: { readonly name: string } | undefined;
  readonly properties: readonly DisplayProperty[];
}

function CardMeta({ issue, creator, project, cycle, properties }: CardMetaProps) {
  const shows = (property: DisplayProperty) => properties.includes(property);
  return (
    <>
      {shows('project') && project !== undefined ? (
        <MetaChip label={project.name} color={project.color} title="Project" />
      ) : null}
      {shows('cycle') && cycle !== undefined ? (
        <MetaChip label={cycle.name} title="Sprint" />
      ) : null}
      {shows('milestone') && issue.milestoneId !== null ? (
        <MetaChip label="Milestone" title="On a milestone" />
      ) : null}
      {shows('dueDate') ? <MetaDate value={issue.dueDate} title="Due date" /> : null}
      {shows('started') ? <MetaDate value={issue.startedAt} title="Started" /> : null}
      {shows('completed') ? <MetaDate value={issue.completedAt} title="Completed" /> : null}
      {shows('created') ? <MetaDate value={issue.createdAt} title="Created" /> : null}
      {shows('updated') ? <MetaDate value={issue.updatedAt} title="Updated" /> : null}
      {shows('creator') ? (
        <IssueActorDisplay actor={resolveIssueActor(issue, 'creator', creator)} />
      ) : null}
    </>
  );
}
