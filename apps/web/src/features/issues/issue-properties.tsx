'use client';

import {
  DEFAULT_ESTIMATE_SCALE,
  ISSUE_REVIEWER_MAX_COUNT,
  PRIORITIES,
} from '@orbit/shared/constants';
import { canSetIssueStatus, permissionsFor } from '@orbit/shared/policy';
import { sprintLabel } from '@orbit/shared/utils';
import { ArrowUpRight, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Avatar } from '@/components/ui/avatar.tsx';
import { Kbd } from '@/components/ui/kbd.tsx';
import { cn } from '@/lib/cn.ts';
import { dangerMenuAction, rowHover } from '@/lib/interaction.ts';
import { HOTKEY_PRIORITY, useHotkey } from '@/lib/keyboard/index.ts';
import { resolveIssueActor } from '@/lib/query/issue-actors.ts';
import type { Cycle, Issue, Milestone, Project } from '@/lib/query/schemas.ts';
import { useUpdateIssue } from '@/lib/query/use-issues.ts';
import { useMilestones } from '@/lib/query/use-milestones.ts';
import { sprintOptions } from '@/lib/sprint-options.ts';
import { DueDateField } from './due-date-field.tsx';
import { EstimateGlyph, estimateLabel } from './estimate-glyph.tsx';
import { IssueActorDisplay } from './issue-actor.tsx';
import { useIssueDeletion } from './issue-deletion.tsx';
import { IssuePicker } from './issue-picker.tsx';
import { PriorityGlyph, priorityLabel } from './priority-glyph.tsx';
import { projectsForTeam } from './project-scope.ts';
import { PropertyMenu } from './property-menu.tsx';
import { ReviewerAvatars } from './reviewer-avatars.tsx';
import { StateGlyph } from './state-glyph.tsx';
import { statesForTeam, useWorkspace } from './workspace-provider.tsx';

type MenuKey =
  | 'status'
  | 'priority'
  | 'assignee'
  | 'reviewers'
  | 'project'
  | 'milestone'
  | 'cycle'
  | 'labels'
  | 'estimate'
  | 'dueDate'
  | 'parent';

const rowClassName = cn(
  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-dense text-text',
  rowHover,
);

export interface IssuePropertiesProps {
  readonly issue: Issue;
  readonly parent?: Issue | null;
  readonly onDeleted?: (() => void) | undefined;
  readonly hotkeyPriority?: number;
}

export function IssueProperties({
  issue,
  parent = null,
  onDeleted,
  hotkeyPriority = HOTKEY_PRIORITY.surface,
}: IssuePropertiesProps) {
  const workspace = useWorkspace();
  const canUpdateFields = permissionsFor(workspace.role).includes('issue:update');
  const canUpdateStatus = permissionsFor(workspace.role).includes('issue:status:update');
  const canSetParent = permissionsFor(workspace.role).includes('issue:create');
  const update = useUpdateIssue();
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);

  const states = statesForTeam(workspace.states, issue.teamId);
  const selectableStates = states.filter((entry) =>
    canSetIssueStatus(workspace.role, entry.category),
  );
  const state = workspace.stateById.get(issue.stateId);
  const actorFor = (row: Issue, role: 'creator' | 'assignee' | 'owner') => {
    const actor = resolveIssueActor(row, role);
    return resolveIssueActor(
      row,
      role,
      actor?.type === 'user' ? workspace.memberById.get(actor.id) : undefined,
    );
  };
  const assignee = actorFor(issue, 'assignee');
  const creator = actorFor(issue, 'creator');
  const owner = actorFor(issue, 'owner');
  const reviewerIds = issue.reviewerIds ?? [];
  const reviewers = reviewerIds.flatMap((id) => {
    const reviewer = workspace.memberById.get(id);
    return reviewer === undefined ? [] : [reviewer];
  });
  const project = workspace.projects.find((entry) => entry.id === issue.projectId);
  const assignableProjects = projectsForTeam(workspace.projects, issue.teamId, issue.projectId);
  const milestonesQuery = useMilestones(issue.projectId);
  const milestones = milestonesQuery.data ?? [];
  const cycles = workspace.cycles;
  const cycle = cycles.find((entry) => entry.id === issue.cycleId);
  const teamLabels = workspace.labels.filter(
    (label) => label.teamId === null || label.teamId === issue.teamId,
  );
  const teamKey = workspace.teams.find((entry) => entry.id === issue.teamId)?.key;
  const parentLabel =
    issue.parentId === null ? 'No parent' : (parent?.identifier ?? 'Parent issue');

  const patch = (values: Parameters<typeof update.mutate>[0]['patch'], _label?: string) => {
    update.mutate({ issue, patch: values });
  };

  const toggle = (key: MenuKey) => (open: boolean) => setOpenMenu(open ? key : null);

  useHotkey('s', () => setOpenMenu('status'), {
    priority: hotkeyPriority,
    label: 'Change status',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateStatus,
  });
  useHotkey('p', () => setOpenMenu('priority'), {
    priority: hotkeyPriority,
    label: 'Change priority',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('a', () => setOpenMenu('assignee'), {
    priority: hotkeyPriority,
    label: 'Assign issue',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('r', () => setOpenMenu('reviewers'), {
    priority: hotkeyPriority,
    label: 'Change reviewers',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('i', () => setOpenMenu('project'), {
    priority: hotkeyPriority,
    label: 'Change project',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('l', () => setOpenMenu('labels'), {
    priority: hotkeyPriority,
    label: 'Change labels',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('shift+e', () => setOpenMenu('estimate'), {
    priority: hotkeyPriority,
    label: 'Change estimate',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey('shift+d', () => setOpenMenu('dueDate'), {
    priority: hotkeyPriority,
    label: 'Change due date',
    section: 'Issues',
    scope: 'issues',
    enabled: canUpdateFields,
  });
  useHotkey(
    'm',
    () => {
      if (issue.projectId !== null) setOpenMenu('milestone');
    },
    {
      priority: hotkeyPriority,
      label: 'Change milestone',
      section: 'Issues',
      scope: 'issues',
      advertised: issue.projectId !== null,
      enabled: canUpdateFields,
    },
  );

  return (
    <aside
      data-testid="issue-properties"
      className="flex w-full shrink-0 flex-col gap-0.5 border-border border-t p-3 lg:min-h-0 lg:w-64 lg:overflow-y-auto lg:border-t-0 lg:border-l"
    >
      <PropertyRow label="Status" shortcut="s">
        <PropertyMenu
          title="Status"
          open={openMenu === 'status'}
          onOpenChange={toggle('status')}
          disabled={!canUpdateStatus}
          options={selectableStates.map((entry) => ({
            id: entry.id,
            label: entry.name,
            icon: <StateGlyph category={entry.category} color={entry.color} />,
          }))}
          selected={[issue.stateId]}
          onSelect={(stateId) => patch({ stateId }, 'Status')}
          testId="menu-status"
        >
          <button type="button" className={rowClassName} data-testid="property-status">
            <span aria-hidden="true" className="flex items-center">
              {state === undefined ? null : (
                <StateGlyph category={state.category} color={state.color} />
              )}
            </span>
            {state?.name ?? 'Unknown'}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <PropertyRow label="Priority" shortcut={shortcutWhen(canUpdateFields, 'p')}>
        <PropertyMenu
          title="Priority"
          disabled={!canUpdateFields}
          open={openMenu === 'priority'}
          onOpenChange={toggle('priority')}
          options={PRIORITIES.map((value) => ({
            id: String(value),
            label: priorityLabel(value),
            icon: <PriorityGlyph priority={value} />,
          }))}
          selected={[String(issue.priority)]}
          onSelect={(value) => patch({ priority: Number(value) }, 'Priority')}
        >
          <button type="button" className={rowClassName} data-testid="property-priority">
            <span aria-hidden="true" className="flex items-center">
              <PriorityGlyph priority={issue.priority} />
            </span>
            {priorityLabel(issue.priority)}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <PropertyRow label="Assignee" shortcut={shortcutWhen(canUpdateFields, 'a')}>
        <PropertyMenu
          title="Assignee"
          disabled={!canUpdateFields}
          open={openMenu === 'assignee'}
          onOpenChange={toggle('assignee')}
          options={[
            { id: 'none', label: 'No assignee' },
            ...workspace.members.map((member) => ({
              id: member.id,
              label: member.name,
              icon: <Avatar name={member.name} src={member.image} size="xs" />,
            })),
          ]}
          selected={assignee?.type === 'agent' ? [] : [assignee?.id ?? 'none']}
          onSelect={(value) => {
            patch({ assigneeId: value === 'none' ? null : value }, 'Assignee');
          }}
        >
          <button type="button" className={rowClassName} data-testid="property-assignee">
            {assignee === null ? (
              <>
                <span aria-hidden="true">
                  <IssueActorDisplay actor={null} />
                </span>
                Unassigned
              </>
            ) : (
              <IssueActorDisplay actor={assignee} showName />
            )}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <PropertyRow label="Owner">
        <div
          className="flex items-center gap-2 px-2 py-1.5 text-dense text-text"
          data-testid="property-owner"
        >
          {owner === null ? 'No owner' : <IssueActorDisplay actor={owner} showName />}
        </div>
      </PropertyRow>

      <PropertyRow label="Creator">
        <div
          className="flex items-center gap-2 px-2 py-1.5 text-dense text-text"
          data-testid="property-creator"
        >
          {creator === null ? 'Unknown creator' : <IssueActorDisplay actor={creator} showName />}
        </div>
      </PropertyRow>

      <PropertyRow label="Reviewers" shortcut={shortcutWhen(canUpdateFields, 'r')}>
        <PropertyMenu
          title="Reviewers"
          disabled={!canUpdateFields}
          multiple
          open={openMenu === 'reviewers'}
          onOpenChange={toggle('reviewers')}
          options={workspace.members.map((member) => ({
            id: member.id,
            label: member.name,
            icon: <Avatar name={member.name} src={member.image} size="xs" />,
            disabled:
              reviewerIds.length >= ISSUE_REVIEWER_MAX_COUNT && !reviewerIds.includes(member.id),
          }))}
          selected={reviewerIds}
          onSelect={(reviewerId) => {
            const removing = reviewerIds.includes(reviewerId);
            if (!removing && reviewerIds.length >= ISSUE_REVIEWER_MAX_COUNT) return;
            patch(
              {
                reviewerIds: removing
                  ? reviewerIds.filter((id) => id !== reviewerId)
                  : [...reviewerIds, reviewerId],
              },
              'Reviewers',
            );
          }}
          testId="menu-reviewers"
        >
          <button type="button" className={rowClassName} data-testid="property-reviewers">
            {reviewers.length === 0 ? (
              'No reviewers'
            ) : (
              <>
                <ReviewerAvatars reviewers={reviewers} />
                <span className="truncate">
                  {reviewers.map((reviewer) => reviewer.name).join(', ')}
                </span>
              </>
            )}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <PropertyRow label="Estimate" shortcut={shortcutWhen(canUpdateFields, 'shift+e')}>
        <PropertyMenu
          title="Estimate"
          disabled={!canUpdateFields}
          open={openMenu === 'estimate'}
          onOpenChange={toggle('estimate')}
          options={[
            { id: 'none', label: estimateLabel(null), icon: <EstimateGlyph points={null} /> },
            ...DEFAULT_ESTIMATE_SCALE.map((points) => ({
              id: String(points),
              label: estimateLabel(points),
              icon: <EstimateGlyph points={points} />,
            })),
          ]}
          selected={issue.estimate === null ? ['none'] : [String(issue.estimate)]}
          onSelect={(value) =>
            patch({ estimate: value === 'none' ? null : Number(value) }, 'Estimate')
          }
          testId="menu-estimate"
        >
          <button type="button" className={rowClassName} data-testid="property-estimate">
            <span aria-hidden="true" className="flex items-center">
              <EstimateGlyph points={issue.estimate} />
            </span>
            {estimateLabel(issue.estimate)}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <PropertyRow label="Labels" shortcut={shortcutWhen(canUpdateFields, 'l')}>
        <PropertyMenu
          title="Labels"
          disabled={!canUpdateFields}
          multiple
          open={openMenu === 'labels'}
          onOpenChange={toggle('labels')}
          options={teamLabels.map((label) => ({
            id: label.id,
            label: label.name,
            icon: (
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: label.color }}
                aria-hidden="true"
              />
            ),
          }))}
          selected={issue.labelIds}
          onSelect={(labelId) =>
            patch(
              {
                labelIds: issue.labelIds.includes(labelId)
                  ? issue.labelIds.filter((entry) => entry !== labelId)
                  : [...issue.labelIds, labelId],
              },
              'Labels',
            )
          }
        >
          <button type="button" className={rowClassName} data-testid="property-labels">
            {issue.labelIds.length === 0
              ? 'No labels'
              : issue.labelIds.map((id) => workspace.labelById.get(id)?.name ?? 'Label').join(', ')}
          </button>
        </PropertyMenu>
      </PropertyRow>

      <ProjectProperty
        issue={issue}
        project={project}
        projects={assignableProjects}
        open={openMenu === 'project'}
        onOpenChange={toggle('project')}
        disabled={!canUpdateFields}
        onSelect={(projectId) => patch({ projectId }, 'Project')}
      />

      <MilestoneProperty
        issue={issue}
        milestones={milestones}
        open={openMenu === 'milestone'}
        onOpenChange={toggle('milestone')}
        disabled={!canUpdateFields}
        onSelect={(milestoneId) => patch({ milestoneId }, 'Milestone')}
      />

      <PropertyRow label="Due date" shortcut={shortcutWhen(canUpdateFields, 'shift+d')}>
        <DueDateField
          value={issue.dueDate}
          open={openMenu === 'dueDate'}
          onOpenChange={toggle('dueDate')}
          onChange={(dueDate) => patch({ dueDate }, 'Due date')}
          disabled={!canUpdateFields}
          triggerClassName={rowClassName}
        />
      </PropertyRow>

      <PropertyRow label="Parent">
        <div className="flex items-center gap-1">
          <IssuePicker
            open={openMenu === 'parent'}
            onOpenChange={toggle('parent')}
            excludedIds={[issue.id, ...(issue.parentId === null ? [] : [issue.parentId])]}
            testId="parent-picker"
            placeholder="Search for a parent issue"
            onPick={(picked) => patch({ parentId: picked.id }, 'Parent')}
          >
            <button
              type="button"
              disabled={!canSetParent}
              className={rowClassName}
              data-testid="property-parent"
            >
              {parentLabel}
              {parent === null ? null : <IssueActorDisplay actor={actorFor(parent, 'assignee')} />}
            </button>
          </IssuePicker>
          {issue.parentId === null ? null : (
            <button
              type="button"
              disabled={!canUpdateFields}
              aria-label="Clear parent"
              data-testid="clear-parent"
              onClick={() => patch({ parentId: null }, 'Parent')}
              className={cn(
                'flex size-6 shrink-0 items-center justify-center rounded-md text-faint hover:text-text',
                rowHover,
              )}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </PropertyRow>

      <SprintProperty
        cycle={cycle}
        cycles={cycles}
        teamKey={teamKey}
        open={openMenu === 'cycle'}
        onOpenChange={toggle('cycle')}
        disabled={!canUpdateFields}
        onSelect={(cycleId) => patch({ cycleId }, 'Sprint')}
      />

      <DeleteIssueRow issue={issue} onDeleted={onDeleted} />
    </aside>
  );
}

function ProjectProperty({
  issue,
  project,
  projects,
  open,
  onOpenChange,
  disabled,
  onSelect,
}: {
  readonly issue: Issue;
  readonly project: Project | undefined;
  readonly projects: readonly Project[];
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly disabled: boolean;
  readonly onSelect: (projectId: string | null) => void;
}) {
  return (
    <PropertyRow label="Project" shortcut={shortcutWhen(!disabled, 'i')}>
      <div className="flex items-center gap-1">
        <PropertyMenu
          title="Project"
          disabled={disabled}
          testId="menu-project"
          open={open}
          onOpenChange={onOpenChange}
          options={[
            { id: 'none', label: 'No project' },
            ...projects.map((entry) => ({ id: entry.id, label: entry.name })),
          ]}
          selected={issue.projectId === null ? ['none'] : [issue.projectId]}
          onSelect={(value) => onSelect(value === 'none' ? null : value)}
        >
          <button type="button" className={rowClassName} data-testid="property-project">
            {project?.name ?? 'No project'}
          </button>
        </PropertyMenu>
        {project === undefined || project.slug === '' ? null : (
          <OpenLink
            href={`/projects/${project.slug}`}
            label={`Open ${project.name}`}
            testId="open-project"
          />
        )}
      </div>
    </PropertyRow>
  );
}

function SprintProperty({
  cycle,
  cycles,
  teamKey,
  open,
  onOpenChange,
  disabled,
  onSelect,
}: {
  readonly cycle: Cycle | undefined;
  readonly cycles: readonly Cycle[];
  readonly teamKey: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly disabled: boolean;
  readonly onSelect: (cycleId: string | null) => void;
}) {
  return (
    <PropertyRow label="Sprint">
      <div className="flex items-center gap-1">
        <PropertyMenu
          title="Sprint"
          disabled={disabled}
          open={open}
          onOpenChange={onOpenChange}
          options={[{ id: 'none', label: 'No sprint' }, ...sprintOptions(cycles)]}
          selected={cycle === undefined ? ['none'] : [cycle.id]}
          onSelect={(value) => onSelect(value === 'none' ? null : value)}
        >
          <button type="button" className={rowClassName} data-testid="property-cycle">
            {cycle === undefined ? 'No sprint' : sprintLabel(cycle)}
          </button>
        </PropertyMenu>
        {cycle === undefined || teamKey === undefined ? null : (
          <OpenLink
            href={`/team/${teamKey.toLowerCase()}/sprint/${cycle.number}`}
            label={`Open ${sprintLabel(cycle)}`}
            testId="open-sprint"
          />
        )}
      </div>
    </PropertyRow>
  );
}

function OpenLink({
  href,
  label,
  testId,
}: {
  readonly href: string;
  readonly label: string;
  readonly testId: string;
}) {
  return (
    <Link
      href={href}
      aria-label={label}
      data-testid={testId}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-md text-faint hover:text-text',
        rowHover,
      )}
    >
      <ArrowUpRight className="size-3.5" aria-hidden="true" />
    </Link>
  );
}

function DeleteIssueRow({
  issue,
  onDeleted,
}: {
  readonly issue: Issue;
  readonly onDeleted?: (() => void) | undefined;
}) {
  const deletion = useIssueDeletion();
  if (deletion?.allowed !== true) return null;

  return (
    <div className="mt-1 border-border border-t pt-2">
      <button
        type="button"
        data-testid="property-delete-issue"
        onClick={() => deletion.request({ issues: [issue], onDeleted })}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-dense',
          dangerMenuAction,
        )}
      >
        <Trash2 className="size-3.5" aria-hidden="true" />
        Delete issue
      </button>
    </div>
  );
}

function MilestoneProperty({
  issue,
  milestones,
  open,
  onOpenChange,
  disabled,
  onSelect,
}: {
  readonly issue: Issue;
  readonly milestones: readonly Milestone[];
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly disabled: boolean;
  readonly onSelect: (milestoneId: string | null) => void;
}) {
  if (issue.projectId === null) {
    return (
      <PropertyRow label="Milestone">
        <p className="px-2 py-1.5 text-dense text-faint" data-testid="property-milestone-empty">
          Pick a project first
        </p>
      </PropertyRow>
    );
  }
  const current = milestones.find((entry) => entry.id === issue.milestoneId);
  return (
    <PropertyRow label="Milestone" shortcut={shortcutWhen(!disabled, 'm')}>
      <PropertyMenu
        title="Milestone"
        disabled={disabled}
        open={open}
        onOpenChange={onOpenChange}
        options={[
          { id: 'none', label: 'No milestone' },
          ...milestones.map((entry) => ({ id: entry.id, label: entry.name })),
        ]}
        selected={issue.milestoneId === null ? ['none'] : [issue.milestoneId]}
        onSelect={(value) => onSelect(value === 'none' ? null : value)}
        testId="menu-milestone"
      >
        <button type="button" className={rowClassName} data-testid="property-milestone">
          {current?.name ?? 'No milestone'}
        </button>
      </PropertyMenu>
    </PropertyRow>
  );
}

function shortcutWhen(enabled: boolean, shortcut: string): string | undefined {
  return enabled ? shortcut : undefined;
}

function PropertyRow({
  label,
  shortcut,
  children,
}: {
  label: string;
  shortcut?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5 px-2 pt-2">
        <span className="text-2xs text-faint uppercase tracking-wide">{label}</span>
        {shortcut === undefined ? null : <Kbd keys={shortcut.split('+')} className="opacity-60" />}
      </div>
      {children}
    </div>
  );
}
