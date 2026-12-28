'use client';

import { PRIORITIES, PRIORITY_LABELS } from '@orbit/shared/constants';
import { canSetIssueStatus } from '@orbit/shared/policy';
import { useMemo } from 'react';
import { Avatar } from '@/components/ui/avatar.tsx';
import { cn } from '@/lib/cn.ts';
import { resolveIssueActor } from '@/lib/query/issue-actors.ts';
import type { Issue, Member, WorkflowState } from '@/lib/query/schemas.ts';
import { useUpdateIssue } from '@/lib/query/use-issues.ts';
import { IssueActorDisplay } from './issue-actor.tsx';
import { PriorityGlyph } from './priority-glyph.tsx';
import { PropertyMenu, type PropertyOption } from './property-menu.tsx';
import { StateGlyph } from './state-glyph.tsx';
import { statesForTeam, useWorkspace } from './workspace-provider.tsx';

function priorityLabel(priority: number): string {
  const labels: Record<number, string> = PRIORITY_LABELS;
  return labels[priority] ?? 'No priority';
}

const TRIGGER =
  'relative z-10 -m-0.5 flex items-center rounded-sm p-0.5 transition-colors duration-[var(--duration-instant)] hover:bg-surface-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none';

export function StatusControl({
  issue,
  state,
  disabled = false,
  testIdPrefix = 'card',
}: {
  readonly issue: Issue;
  readonly state: WorkflowState | undefined;
  readonly disabled?: boolean;
  readonly testIdPrefix?: string;
}) {
  const workspace = useWorkspace();
  const update = useUpdateIssue();

  const options = useMemo<PropertyOption[]>(
    () =>
      statesForTeam(workspace.states, issue.teamId)
        .filter((entry) => canSetIssueStatus(workspace.role, entry.category))
        .map((entry) => ({
          id: entry.id,
          label: entry.name,
          icon: <StateGlyph category={entry.category} color={entry.color} />,
        })),
    [workspace.role, workspace.states, issue.teamId],
  );

  const glyph =
    state === undefined ? null : (
      <StateGlyph category={state.category} color={state.color} title={state.name} />
    );

  if (disabled || state === undefined) return glyph;

  return (
    <PropertyMenu
      title="Change status"
      options={options}
      selected={[issue.stateId]}
      testId="card-status-menu"
      onSelect={(stateId) => {
        if (stateId !== issue.stateId) update.mutate({ issue, patch: { stateId } });
      }}
    >
      <button
        type="button"
        aria-label={`Status: ${state.name}`}
        data-testid={`${testIdPrefix}-status-${issue.identifier}`}
        onClick={(event) => event.stopPropagation()}
        className={cn(TRIGGER)}
      >
        {glyph}
      </button>
    </PropertyMenu>
  );
}

export function PriorityControl({
  issue,
  disabled = false,
}: {
  readonly issue: Issue;
  readonly disabled?: boolean;
}) {
  const update = useUpdateIssue();

  const options = useMemo<PropertyOption[]>(
    () =>
      PRIORITIES.map((priority) => ({
        id: String(priority),
        label: priorityLabel(priority),
        icon: <PriorityGlyph priority={priority} />,
      })),
    [],
  );

  if (disabled) return <PriorityGlyph priority={issue.priority} />;

  return (
    <PropertyMenu
      title="Set priority"
      options={options}
      selected={[String(issue.priority)]}
      testId="card-priority-menu"
      onSelect={(value) => {
        const priority = Number(value);
        if (Number.isInteger(priority) && priority !== issue.priority) {
          update.mutate({ issue, patch: { priority } });
        }
      }}
    >
      <button
        type="button"
        aria-label={`Priority: ${priorityLabel(issue.priority)}`}
        data-testid={`card-priority-${issue.identifier}`}
        onClick={(event) => event.stopPropagation()}
        className={cn(TRIGGER)}
      >
        <PriorityGlyph priority={issue.priority} />
      </button>
    </PropertyMenu>
  );
}

export function AssigneeControl({
  issue,
  assignee,
  size = 'sm',
  testIdPrefix = 'card',
}: {
  readonly issue: Issue;
  readonly assignee: Member | undefined;
  readonly size?: 'xs' | 'sm';
  readonly testIdPrefix?: string;
}) {
  const workspace = useWorkspace();
  const update = useUpdateIssue();
  const actor = resolveIssueActor(issue, 'assignee', assignee);

  const options = useMemo<PropertyOption[]>(
    () => [
      { id: '', label: 'No assignee' },
      ...workspace.members.map((member) => ({
        id: member.id,
        label: member.name,
        icon: <Avatar name={member.name} src={member.image} size="xs" />,
      })),
    ],
    [workspace.members],
  );

  return (
    <PropertyMenu
      title="Assign to"
      align="end"
      options={options}
      selected={[actor?.type === 'agent' ? `agent:${actor.id}` : (actor?.id ?? '')]}
      testId="card-assignee-menu"
      onSelect={(value) => {
        const assigneeId = value === '' ? null : value;
        if (actor?.type === 'agent' || assigneeId !== issue.assigneeId) {
          update.mutate({ issue, patch: { assigneeId } });
        }
      }}
    >
      <button
        type="button"
        aria-label="Change assignee"
        data-testid={`${testIdPrefix}-assignee-${issue.identifier}`}
        onClick={(event) => event.stopPropagation()}
        className={cn(TRIGGER, 'ml-auto')}
      >
        <IssueActorDisplay actor={actor} size={size} />
      </button>
    </PropertyMenu>
  );
}
