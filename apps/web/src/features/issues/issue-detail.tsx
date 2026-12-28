'use client';

import { ISSUE_DESCRIPTION_MAX_LENGTH } from '@orbit/shared/constants';
import { permissionsFor } from '@orbit/shared/policy';
import { Bell, BellOff, Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { EmptyState } from '@/components/ui/empty-state.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { useToast } from '@/components/ui/toast.tsx';
import { AttachmentGallery } from '@/features/attachments/attachment-gallery.tsx';
import { CommentThread } from '@/features/comments/comment-thread.tsx';
import { ViewerPresence } from '@/features/comments/viewer-presence.tsx';
import { RichTextEditor } from '@/features/docs/editor/rich-text-editor.tsx';
import { uploadAttachment } from '@/features/docs/upload.ts';
import { useAutosave } from '@/features/docs/use-autosave.ts';
import { IssuePullRequests } from '@/features/pulls/issue-pull-requests.tsx';
import { HOTKEY_PRIORITY, ownsKeyboardLayer, useHotkey } from '@/lib/keyboard/index.ts';
import { apiFetch, messageOf } from '@/lib/query/fetcher.ts';
import type { Issue, Member, Team } from '@/lib/query/schemas.ts';
import { subscribedSchema } from '@/lib/query/schemas.ts';
import { useComments } from '@/lib/query/use-comments.ts';
import { useIssueDetail, useUpdateIssue } from '@/lib/query/use-issues.ts';
import { useMarkDuplicate } from '@/lib/query/use-relations.ts';
import { DuplicateBanner } from './duplicate-banner.tsx';
import { IssueActionsMenu } from './issue-actions.tsx';
import { IssueCopyActions } from './issue-copy-actions.tsx';
import { DELETE_ISSUE_BINDING, useIssueDeletion } from './issue-deletion.tsx';
import { IssuePicker } from './issue-picker.tsx';
import { IssueProperties } from './issue-properties.tsx';
import { IssueRelations } from './issue-relations.tsx';
import { PriorityGlyph } from './priority-glyph.tsx';
import { StateGlyph } from './state-glyph.tsx';
import { SubIssues } from './sub-issues.tsx';
import { useWorkspace } from './workspace-provider.tsx';

export interface IssueDetailViewProps {
  readonly identifier: string;
  readonly known?: Issue;
  readonly onDeleted?: (() => void) | undefined;
  readonly focusCommentId?: string | null;
  readonly focusActivity?: boolean;
  readonly hotkeyPriority?: number;
}

export function teamIssuesPath(teams: readonly Team[], teamId: string): string {
  const key = teams.find((team) => team.id === teamId)?.key;
  return key === undefined ? '/my-issues' : `/team/${key.toLowerCase()}/issues`;
}

export function IssueTitle({
  issue,
  onCommit,
  editable = true,
}: {
  readonly issue: Issue;
  readonly onCommit: (title: string) => void;
  readonly editable?: boolean;
}) {
  const [draft, setDraft] = useState(issue.title);
  const server = useRef(issue.title);

  useEffect(() => {
    if (server.current === issue.title) return;
    const untouched = draft === server.current;
    server.current = issue.title;
    if (untouched) setDraft(issue.title);
  }, [issue.title, draft]);

  const size = (node: HTMLTextAreaElement | null): undefined => {
    if (node === null) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  };

  const abandoned = useRef(false);

  const commit = () => {
    if (abandoned.current) {
      abandoned.current = false;
      return;
    }
    const next = draft.trim();
    if (next.length === 0) {
      setDraft(issue.title);
      return;
    }
    if (next !== issue.title) onCommit(next);
  };

  return (
    <textarea
      ref={size}
      rows={1}
      value={draft}
      readOnly={!editable}
      spellCheck={false}
      aria-label="Issue title"
      data-testid="issue-title"
      onChange={(event) => {
        setDraft(event.target.value);
        size(event.currentTarget);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
          return;
        }
        if (event.key === 'Escape') {
          abandoned.current = true;
          setDraft(issue.title);
          event.currentTarget.blur();
        }
      }}
      className="-mx-1 w-[calc(100%+0.5rem)] resize-none overflow-hidden rounded-md border-0 bg-transparent px-1 font-medium text-text text-xl leading-tight outline-none transition-colors duration-[var(--duration-fast)] placeholder:text-faint hover:bg-surface-2 focus:bg-transparent"
      placeholder="Issue title"
    />
  );
}

function canSaveIssueDescription(description: string): boolean {
  return description.length <= ISSUE_DESCRIPTION_MAX_LENGTH;
}

export function IssueBody({
  issue,
  members,
  onCommit,
  editable = true,
}: {
  readonly issue: Issue;
  readonly members: readonly Member[];
  readonly onCommit: (description: string) => Promise<unknown>;
  readonly editable?: boolean;
}) {
  const { toast } = useToast();
  const [draft, setDraft] = useState(issue.description);

  const upload = useCallback(
    async (file: File) => {
      try {
        return await uploadAttachment('issue', issue.id, file);
      } catch (error: unknown) {
        toast({
          title: 'Could not attach that file',
          description: messageOf(error),
          tone: 'danger',
        });
        throw error;
      }
    },
    [issue.id, toast],
  );
  const autosave = useAutosave({
    value: draft,
    save: onCommit,
    canSave: canSaveIssueDescription,
  });
  const flush = autosave.saveNow;
  const settled = autosave.status === 'saved';
  const server = useRef(issue.description);

  useEffect(() => flush, [flush]);

  useEffect(() => {
    if (server.current === issue.description || !settled) return;
    server.current = issue.description;
    setDraft(issue.description);
  }, [issue.description, settled]);

  return (
    <RichTextEditor
      value={draft}
      onChange={setDraft}
      members={members}
      editable={editable}
      placeholder="Add a description, markdown works."
      ariaLabel="Issue description"
      testId="issue-description"
      {...(editable ? { onForceSave: flush, onBlur: flush, onUpload: upload } : {})}
      footer={
        canSaveIssueDescription(draft) ? undefined : (
          <p
            className="mt-2 text-danger text-xs"
            role="alert"
            data-testid="issue-description-limit"
          >
            Description must be 500,000 characters or fewer.
          </p>
        )
      }
    />
  );
}

export function IssueDetailView({
  identifier,
  known,
  onDeleted,
  focusCommentId = null,
  focusActivity = false,
  hotkeyPriority = HOTKEY_PRIORITY.surface,
}: IssueDetailViewProps) {
  const { toast } = useToast();
  const router = useRouter();
  const workspace = useWorkspace();
  const canEditIssueContent = permissionsFor(workspace.role).includes('issue:content:update');
  const detail = useIssueDetail(identifier, known);
  const issue = detail.data?.issue;
  const redirectedIdentifier = useRef<string | null>(null);
  const comments = useComments(issue?.id ?? null);
  const activityEnd = useRef<HTMLDivElement>(null);
  const landedActivity = useRef(false);
  const activityReady = !detail.isPlaceholderData && comments.isSuccess;

  useEffect(() => {
    if (!(focusActivity && activityReady) || landedActivity.current) return;
    const hasFocusedComment = comments.data?.some((entry) => entry.comment.id === focusCommentId);
    if (!hasFocusedComment) activityEnd.current?.scrollIntoView({ block: 'end' });
    landedActivity.current = true;
  }, [focusActivity, activityReady, comments.data, focusCommentId]);

  const update = useUpdateIssue();
  const deletion = useIssueDeletion();

  const [subscribed, setSubscribed] = useState<boolean | null>(null);

  useEffect(() => {
    const canonicalIdentifier = issue?.identifier;
    if (canonicalIdentifier === undefined || canonicalIdentifier === identifier) {
      redirectedIdentifier.current = null;
      return;
    }
    if (onDeleted !== undefined || redirectedIdentifier.current === canonicalIdentifier) return;
    redirectedIdentifier.current = canonicalIdentifier;
    router.replace(`/issue/${encodeURIComponent(canonicalIdentifier)}`);
  }, [identifier, issue?.identifier, onDeleted, router]);

  const teams = workspace.teams;
  const leave = useCallback(() => {
    if (onDeleted !== undefined) {
      onDeleted();
      return;
    }
    if (issue !== undefined) router.push(teamIssuesPath(teams, issue.teamId));
  }, [onDeleted, router, teams, issue]);

  const askToDelete = useCallback(
    (event: KeyboardEvent) => {
      if (ownsKeyboardLayer(event.target)) return;
      if (issue === undefined) return;
      deletion?.request({ issues: [issue], onDeleted: leave });
    },
    [deletion, issue, leave],
  );

  const [pickingDuplicate, setPickingDuplicate] = useState(false);
  const markDuplicate = useMarkDuplicate(issue?.id ?? '');

  useHotkey(DELETE_ISSUE_BINDING, askToDelete, {
    label: 'Delete issue',
    section: 'Issues',
    scope: 'issues',
    priority: hotkeyPriority,
    enabled: issue !== undefined && deletion?.allowed === true,
  });

  const canMarkDuplicate = permissionsFor(workspace.role).includes('issue:update');

  useHotkey('shift+m', () => setPickingDuplicate(true), {
    label: 'Mark as duplicate of...',
    section: 'Issues',
    scope: 'issues',
    priority: hotkeyPriority,
    enabled: issue !== undefined && canMarkDuplicate,
  });

  if (detail.isPending) {
    return (
      <div className="flex flex-col gap-3 p-6">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (issue === undefined || detail.data === undefined) {
    return (
      <EmptyState
        icon={<Check strokeWidth={1.75} aria-hidden="true" />}
        title="Issue not found"
        description={`Nothing here matches ${identifier}.`}
      />
    );
  }

  const state = workspace.stateById.get(issue.stateId);
  const isSubscribed = subscribed ?? detail.data.subscribed;

  const toggleSubscribe = async () => {
    const previous = isSubscribed;
    const next = !previous;
    setSubscribed(next);
    try {
      const result = await apiFetch(`/api/issues/${issue.id}/subscribe`, subscribedSchema, {
        method: 'POST',
        body: { subscribed: next },
      });
      setSubscribed(result.subscribed);
    } catch (error: unknown) {
      setSubscribed(previous);
      toast({
        title: 'Could not change your subscription',
        description: messageOf(error),
        tone: 'danger',
      });
    }
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-y-auto lg:flex-row lg:overflow-visible"
      data-testid="issue-detail"
    >
      {pickingDuplicate ? (
        <IssuePicker
          open={pickingDuplicate}
          onOpenChange={setPickingDuplicate}
          excludedIds={[issue.id]}
          testId="mark-duplicate-dialog"
          placeholder="Search for survivor issue"
          onPick={(picked) => markDuplicate.mutate(picked.id)}
        >
          <span className="sr-only">Mark duplicate picker</span>
        </IssuePicker>
      ) : null}

      <div
        className="min-h-0 min-w-0 flex-none lg:flex-1 lg:overflow-y-auto"
        data-testid="issue-detail-main"
      >
        <header className="flex items-center gap-2 border-border border-b px-5 py-2.5">
          <span data-numeric className="text-2xs text-faint">
            {issue.identifier}
          </span>
          {state === undefined ? null : (
            <span className="flex items-center gap-1.5 text-2xs text-muted">
              <StateGlyph category={state.category} color={state.color} />
              {state.name}
            </span>
          )}
          <PriorityGlyph priority={issue.priority} />
          <div className="ml-auto flex items-center gap-3">
            <IssueCopyActions issue={issue} />
            <ViewerPresence issueId={issue.id} />
            <Button
              size="sm"
              variant="ghost"
              data-testid="subscribe-toggle"
              onClick={() => {
                toggleSubscribe();
              }}
            >
              {isSubscribed ? (
                <Bell className="size-3.5" aria-hidden="true" />
              ) : (
                <BellOff className="size-3.5" aria-hidden="true" />
              )}
              {isSubscribed ? 'Subscribed' : 'Subscribe'}
            </Button>
            <IssueActionsMenu issue={issue} onDeleted={leave} />
          </div>
        </header>

        <div className="mx-auto flex max-w-3xl flex-col gap-6 px-5 py-6">
          <DuplicateBanner issueId={issue.id} />
          <IssueTitle
            key={`${issue.id}:title`}
            issue={issue}
            editable={canEditIssueContent}
            onCommit={(title) => update.mutate({ issue, patch: { title } })}
          />

          <section className="flex flex-col gap-2">
            <IssueBody
              key={`${issue.id}:body`}
              issue={issue}
              members={workspace.members}
              editable={canEditIssueContent}
              onCommit={async (description) =>
                await update.mutateAsync({ issue, patch: { description } })
              }
            />
          </section>

          {detail.isPlaceholderData ? null : (
            <>
              <AttachmentGallery attachments={detail.data.attachments} />
              <SubIssues issue={issue} subIssues={detail.data.subIssues} />
              <IssueRelations issue={issue} canMarkDuplicate={canMarkDuplicate} />
            </>
          )}

          {detail.isPlaceholderData ? (
            <div className="flex flex-col gap-2" data-testid="issue-activity-pending">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : (
            <>
              <IssuePullRequests issueId={issue.id} />

              <CommentThread
                issueId={issue.id}
                comments={comments.data ?? []}
                activity={detail.data.activity}
                members={workspace.members}
                focusCommentId={focusCommentId}
              />
              <div ref={activityEnd} data-testid="issue-activity-end" />
            </>
          )}
        </div>
      </div>

      <IssueProperties
        issue={issue}
        parent={detail.data.parent}
        onDeleted={leave}
        hotkeyPriority={hotkeyPriority}
      />
    </div>
  );
}
