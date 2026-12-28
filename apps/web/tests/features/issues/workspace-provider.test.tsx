import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
} from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as nextNavigation from 'next/navigation';
import { ToastProvider } from '@/components/ui/toast.tsx';
import type { WorkspaceData } from '@/features/issues/workspace-provider.tsx';
import { HotkeyProvider } from '@/lib/keyboard/index.ts';
import { queryKeys } from '@/lib/query/keys.ts';
import type { Bootstrap } from '@/lib/query/schemas.ts';
import { sprintOptions } from '@/lib/sprint-options.ts';
import { restoreModulesAfterThisFile } from '../../../tests-support.ts';

await restoreModulesAfterThisFile(['next/navigation']);

mock.module('next/navigation', () => ({
  ...nextNavigation,
  useRouter: () => ({ push: mock(), replace: mock(), refresh: mock(), prefetch: mock() }),
  usePathname: () => pathname,
}));

let pathname = '/team/eng/issues';

const realQuickCreate = { ...(await import('@/features/issues/quick-create.tsx')) };
mock.module('@/features/issues/quick-create.tsx', () => ({
  QuickCreateDialog: ({
    open,
    defaultAssigneeId,
  }: {
    readonly open: boolean;
    readonly defaultAssigneeId: string | null;
  }) => {
    const deletion = useIssueDeletion();
    return open ? (
      <span
        data-testid="quick-create-probe"
        data-assignee={defaultAssigneeId ?? 'none'}
        data-deletion={deletion === null ? 'missing' : 'provided'}
      >
        Create issue
      </span>
    ) : null;
  },
}));

afterAll(() => {
  mock.module('@/features/issues/quick-create.tsx', () => realQuickCreate);
});

const { IssueWorkspaceProvider, toOrgRole, useWorkspace, workspaceFrom } = await import(
  '@/features/issues/workspace-provider.tsx'
);
const { canDeleteIssues, useIssueDeletion } = await import('@/features/issues/issue-deletion.tsx');

const originalFetch = globalThis.fetch;
const fetchBootstrap = mock(() => Promise.resolve(Response.json(bootstrap('member'))));

function bootstrap(role: string): Bootstrap {
  return {
    userId: 'user_1',
    organizationId: 'org_1',
    role,
    teams: [],
    activeTeamId: null,
    states: [],
    labels: [],
    members: [
      {
        id: 'user_1',
        name: 'Alex',
        email: 'alex@orbit.example',
        image: null,
        handle: 'alex',
        role: 'member',
      },
    ],
    projects: [],
    cycles: [],
    issues: [],
  };
}

function stubBootstrap(): void {
  fetchBootstrap.mockClear();
  globalThis.fetch = fetchBootstrap as unknown as typeof fetch;
}

const observedWorkspaces: WorkspaceData[] = [];

function Probe() {
  const deletion = useIssueDeletion();
  const workspace = useWorkspace();
  observedWorkspaces.push(workspace);
  return (
    <>
      <span data-testid="probe">{deletion === null ? 'no provider' : 'provided'}</span>
      <button type="button" onClick={() => workspace.openQuickCreate()}>
        Open create
      </button>
    </>
  );
}

function mountShell(seedBootstrap = false, role = 'member') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (seedBootstrap) client.setQueryData(queryKeys.bootstrap(null), bootstrap(role));
  const shell = () => (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <HotkeyProvider>
          <IssueWorkspaceProvider>
            <Probe />
          </IssueWorkspaceProvider>
        </HotkeyProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
  const view = render(shell());
  return { rerenderShell: () => view.rerender(shell()), client };
}

beforeEach(() => {
  observedWorkspaces.length = 0;
  stubBootstrap();
});

afterEach(() => {
  pathname = '/team/eng/issues';
  window.history.replaceState(null, '', '/');
  globalThis.fetch = originalFetch;
  setSystemTime();
});

function SprintProbe() {
  const workspace = useWorkspace();
  return (
    <span data-testid="sprint-probe">
      {sprintOptions(workspace.cycles)
        .map((cycle) => cycle.label)
        .join(', ')}
    </span>
  );
}

describe('the issue workspace shell', () => {
  it('keeps workspace metadata stable across navigation and reads the current creation route', async () => {
    const { rerenderShell, client } = mountShell(true, 'admin');
    const initial = observedWorkspaces.at(-1);
    expect(initial).toBeDefined();
    pathname = '/standup';
    window.history.replaceState(null, '', '/standup?person=user_1');
    rerenderShell();
    expect(observedWorkspaces.at(-1)).toBe(initial);
    await userEvent.setup().keyboard('c');
    expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-assignee', 'user_1');
    pathname = '/my-issues';
    window.history.replaceState(null, '', '/my-issues?person=user_1');
    rerenderShell();
    expect(observedWorkspaces.at(-1)).toBe(initial);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open create' }));
    expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-assignee', 'none');
    client.clear();
  });

  it('uses the standup person selected at the time creation opens', async () => {
    pathname = '/standup';
    mountShell(true, 'admin');
    window.history.replaceState(null, '', '/standup?person=user_1');
    await userEvent.setup().keyboard('c');
    expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-assignee', 'user_1');
  });

  for (const person of [null, 'unassigned', 'unknown']) {
    it(`leaves the assignee empty for standup selection ${person}`, async () => {
      pathname = '/standup';
      window.history.replaceState(
        null,
        '',
        person === null ? '/standup' : `/standup?person=${person}`,
      );
      mountShell(true, 'admin');
      await userEvent.setup().click(screen.getByRole('button', { name: 'Open create' }));
      expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-assignee', 'none');
    });
  }

  it('ignores a person query parameter outside standup', async () => {
    window.history.replaceState(null, '', '/team/eng/issues?person=user_1');
    mountShell(true, 'admin');
    await userEvent.setup().keyboard('c');
    expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-assignee', 'none');
  });

  it('does not open quick create for guests through a shortcut or a button', async () => {
    mountShell(true, 'guest');
    const user = userEvent.setup();
    await user.keyboard('c');
    expect(screen.queryByTestId('quick-create-probe')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open create' }));
    expect(screen.queryByTestId('quick-create-probe')).toBeNull();
  });

  it('updates sprint choices on focus after a week changes without changing cached dates', async () => {
    const start = Date.parse('2026-09-10T00:00:00Z');
    setSystemTime(start);
    const data: Bootstrap = {
      ...bootstrap('member'),
      cycles: [
        {
          id: 'second',
          number: 2,
          name: '',
          teamId: null,
          startsAt: '2026-09-10T00:00:00Z',
          endsAt: '2026-09-17T00:00:00Z',
          completedAt: null,
        },
        {
          id: 'third',
          number: 3,
          name: '',
          teamId: null,
          startsAt: '2026-09-17T00:00:00Z',
          endsAt: '2026-09-24T00:00:00Z',
          completedAt: null,
        },
      ],
    };
    globalThis.fetch = mock(() => Promise.resolve(Response.json(data))) as unknown as typeof fetch;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.bootstrap(null), data);
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <HotkeyProvider>
            <IssueWorkspaceProvider>
              <SprintProbe />
            </IssueWorkspaceProvider>
          </HotkeyProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('sprint-probe')).toHaveTextContent(
      'Current sprint (Sprint 2), Sprint 3',
    );
    await act(() => {
      setSystemTime(start + 7 * 86_400_000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.getByTestId('sprint-probe')).toHaveTextContent('Current sprint (Sprint 3)');
    expect(screen.getByTestId('sprint-probe')).not.toHaveTextContent('Sprint 2');
    client.clear();
  });

  it('puts issue deletion in reach of every issue surface below it', async () => {
    mountShell();

    expect((await screen.findByTestId('probe')).textContent).toBe('provided');
  });

  it('opens quick create with C without fetching cached workspace metadata again', async () => {
    mountShell(true, 'admin');

    await userEvent.setup().keyboard('c');

    expect(screen.getByTestId('quick-create-probe')).toBeInTheDocument();
    expect(screen.getByTestId('quick-create-probe')).toHaveAttribute('data-deletion', 'provided');
    expect(fetchBootstrap).not.toHaveBeenCalled();
  });
});

describe('workspaceFrom', () => {
  const noop = () => undefined;

  it('carries the role the server reported into the workspace the UI reads', () => {
    expect(workspaceFrom(bootstrap('member'), noop).role).toBe('member');
    expect(workspaceFrom(bootstrap('admin'), noop).role).toBe('admin');
    expect(workspaceFrom(bootstrap('contributor'), noop).role).toBe('contributor');
  });

  it('falls back to the least powerful role for a payload it does not recognise', () => {
    expect(workspaceFrom(bootstrap('superuser'), noop).role).toBe('guest');
    expect(workspaceFrom(undefined, noop).role).toBe('guest');
    expect(workspaceFrom(undefined, noop).ready).toBe(false);
  });
});

describe('toOrgRole', () => {
  it('keeps a known role and falls back to the least powerful one', () => {
    expect(toOrgRole('admin')).toBe('admin');
    expect(toOrgRole('member')).toBe('member');
    expect(toOrgRole('owner')).toBe('guest');
    expect(toOrgRole(undefined)).toBe('guest');
  });
});

describe('canDeleteIssues', () => {
  it('reads the shared policy rather than a second copy of the rules', () => {
    expect(canDeleteIssues('admin')).toBe(true);
    expect(canDeleteIssues('member')).toBe(false);
    expect(canDeleteIssues('contributor')).toBe(false);
    expect(canDeleteIssues('guest')).toBe(false);
  });
});
