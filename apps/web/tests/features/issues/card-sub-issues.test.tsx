import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { OrgRole } from '@orbit/shared/constants';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactElement, useState } from 'react';
import { ToastProvider } from '@/components/ui/toast.tsx';
import * as workspaceProvider from '@/features/issues/workspace-provider.tsx';
import type { Issue, Member, WorkflowState } from '@/lib/query/schemas.ts';
import { CardSubIssues } from '../../../src/features/issues/card-sub-issues.tsx';
import { restoreModulesAfterThisFile } from '../../../tests-support.ts';

await restoreModulesAfterThisFile(['@/features/issues/workspace-provider.tsx']);

const realUseWorkspace = workspaceProvider.useWorkspace;

mock.module('@/features/issues/workspace-provider.tsx', () => ({
  ...workspaceProvider,
  useWorkspace: realUseWorkspace,
}));

function state(id: string, name: string, category: string): WorkflowState {
  return { id, teamId: 'team_1', name, category, color: '#5a63c8', position: 1 };
}

const states = [
  state('todo', 'Todo', 'unstarted'),
  state('doing', 'In Progress', 'started'),
  state('done', 'Done', 'completed'),
];

const member: Member = {
  id: 'user_2',
  name: 'Aditi Rao',
  email: 'aditi@example.com',
  image: null,
  handle: 'aditi',
  role: 'member',
};

function issue(number: number, overrides: Partial<Issue> = {}): Issue {
  return {
    id: `issue_${number}`,
    organizationId: 'org_1',
    teamId: 'team_1',
    number,
    identifier: `ENG-${number}`,
    title: `Task ${number}`,
    description: '',
    stateId: 'todo',
    priority: 0,
    creatorId: 'user_1',
    assigneeId: null,
    projectId: 'project_1',
    milestoneId: null,
    cycleId: 'cycle_1',
    parentId: 'issue_1',
    estimate: null,
    dueDate: null,
    sortOrder: number,
    startedAt: null,
    completedAt: null,
    canceledAt: null,
    stateEnteredAt: '2026-01-01T00:00:00.000Z',
    syncId: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivedAt: null,
    labelIds: [],
    ...overrides,
  };
}

const parent = issue(1, { parentId: null });
const onOpen = mock();

function Harness({ subIssues }: { readonly subIssues: readonly Issue[] }) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <CardSubIssues
      parent={parent}
      subIssues={subIssues}
      collapsed={collapsed}
      readOnly={false}
      onToggle={() => setCollapsed((current) => !current)}
      onOpen={onOpen}
    />
  );
}

function show(subIssues: readonly Issue[], role: OrgRole = 'member') {
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <workspaceProvider.WorkspaceDataProvider
          value={{
            ...workspaceProvider.workspaceFrom(undefined, () => undefined),
            role,
            states,
            members: [member],
            stateById: new Map(states.map((entry) => [entry.id, entry])),
            memberById: new Map([[member.id, member]]),
          }}
        >
          {node}
        </workspaceProvider.WorkspaceDataProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
  return render(wrap(<Harness subIssues={subIssues} />));
}

const nativeFetch = globalThis.fetch;
const requests: { url: string; body: unknown }[] = [];

beforeEach(() => {
  requests.length = 0;
  onOpen.mockClear();
  globalThis.fetch = Object.assign(
    (url: unknown, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
      return Promise.resolve(Response.json({ issue: issue(9) }));
    },
    { preconnect: nativeFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = nativeFetch;
});

describe('CardSubIssues', () => {
  it('shows the status and assignee of each sub-issue, open work first', () => {
    show([
      issue(2, { stateId: 'done' }),
      issue(3, { stateId: 'doing', assigneeId: member.id }),
      issue(4),
    ]);

    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'card-sub-issue-ENG-3',
      'card-sub-issue-ENG-4',
      'card-sub-issue-ENG-2',
    ]);
    const doing = within(screen.getByTestId('card-sub-issue-ENG-3'));
    expect(doing.getByRole('button', { name: 'Status: In Progress' })).toBeInTheDocument();
    expect(doing.getByTitle('Aditi Rao')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('card-sub-issue-ENG-4')).getByLabelText('Unassigned'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Sub-issues, 1 of 3 closed', expanded: true }),
    ).toBeInTheDocument();
  });

  it('keeps progress and assignees visible when collapsed', () => {
    show([issue(2, { assigneeId: member.id }), issue(3, { assigneeId: member.id })]);
    fireEvent.click(screen.getByRole('button', { name: 'Sub-issues, 0 of 2 closed' }));

    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.getByText('0/2')).toBeInTheDocument();
    expect(screen.getAllByTitle('Aditi Rao')).toHaveLength(1);
  });

  it('limits a long list until asked for the rest', () => {
    show([2, 3, 4, 5, 6, 7, 8].map((number) => issue(number)));
    expect(screen.getAllByRole('listitem')).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(7);
  });

  it('opens the sub-issue that was clicked', () => {
    show([issue(2)]);
    fireEvent.click(screen.getByRole('link', { name: 'Task 2' }));
    expect(onOpen).toHaveBeenCalledWith('issue_2');
  });

  it('creates a sub-issue under the parent and stays ready for the next one', async () => {
    show([issue(2)], 'admin');
    fireEvent.click(screen.getByRole('button', { name: 'Add a sub-issue to ENG-1' }));
    const input = screen.getByRole('textbox', { name: 'New sub-issue of ENG-1' });
    fireEvent.change(input, { target: { value: '  Write the docs ' } });
    const form = input.closest('form');
    if (form === null) throw new Error('missing form');
    fireEvent.submit(form);

    await waitFor(() => expect(input).toHaveValue(''));
    expect(requests[0]).toMatchObject({
      url: '/api/issues',
      body: {
        title: 'Write the docs',
        parentId: 'issue_1',
        teamId: 'team_1',
        projectId: 'project_1',
        cycleId: 'cycle_1',
      },
    });
  });

  it('lets a guest change sub-issue status but not complete it or change other fields', async () => {
    const user = userEvent.setup();
    show([issue(2, { assigneeId: member.id })], 'guest');
    const row = within(screen.getByTestId('card-sub-issue-ENG-2'));
    await user.click(row.getByRole('button', { name: 'Status: Todo' }));
    const menu = await screen.findByTestId('card-status-menu');
    expect(within(menu).getByRole('menuitemradio', { name: 'In Progress' })).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitemradio', { name: 'Done' })).toBeNull();
    await user.click(within(menu).getByRole('menuitemradio', { name: 'In Progress' }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.body).toMatchObject({ stateId: 'doing' });
    expect(row.getByTitle('Aditi Rao')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add a sub-issue/ })).toBeNull();
  });
});
