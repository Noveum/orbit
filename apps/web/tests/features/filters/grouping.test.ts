import { describe, expect, it } from 'bun:test';
import type { Issue } from '@/lib/query/schemas.ts';
import type { GroupContext } from '../../../src/features/filters/grouping.ts';
import { groupIssues, groupKeysOf } from '../../../src/features/filters/grouping.ts';

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue_1',
    organizationId: 'org_1',
    teamId: 'team_1',
    number: 1,
    identifier: 'ENG-1',
    title: 'An issue',
    description: '',
    stateId: 'state_todo',
    priority: 0,
    creatorId: 'user_1',
    assigneeId: null,
    projectId: null,
    milestoneId: null,
    cycleId: null,
    parentId: null,
    estimate: null,
    dueDate: null,
    sortOrder: 1024,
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

const context: GroupContext = {
  states: [
    {
      id: 'state_todo',
      teamId: 'team_1',
      name: 'Todo',
      category: 'unstarted',
      color: '#5d6272',
      position: 1,
    },
  ],
  members: [],
  projects: [
    {
      id: 'project_1',
      slug: '1',
      name: 'Atlas',
      status: 'planned',
      color: '#5a63c8',
      icon: 'box',
      teamIds: [],
    },
  ],
  cycles: [],
  labels: [
    { id: 'label_bug', teamId: null, name: 'Bug', color: '#cc4b4b' },
    { id: 'label_perf', teamId: null, name: 'Performance', color: '#c78a2e' },
  ],
};

const options = { showEmptyGroups: false, ordering: 'manual' } as const;

describe('groupKeysOf', () => {
  it('places an issue with several labels in each of their groups', () => {
    expect(groupKeysOf(issue({ labelIds: ['label_bug', 'label_perf'] }), 'label')).toEqual([
      'label_bug',
      'label_perf',
    ]);
  });

  it('does not throw when an imported issue has a non-array labelIds', () => {
    const malformed = issue({ labelIds: null as unknown as string[] });
    expect(groupKeysOf(malformed, 'label')).toEqual(['none']);
  });

  it('falls back to the unset bucket when a field is empty', () => {
    expect(groupKeysOf(issue(), 'label')).toEqual(['none']);
    expect(groupKeysOf(issue(), 'assignee')).toEqual(['none']);
    expect(groupKeysOf(issue(), 'project')).toEqual(['none']);
    expect(groupKeysOf(issue(), 'cycle')).toEqual(['none']);
    expect(groupKeysOf(issue(), 'none')).toEqual(['all']);
  });
});

describe('groupIssues', () => {
  it('groups agents separately from unassigned and preserves canonical human names without members', () => {
    const groups = groupIssues(
      [
        issue({
          id: 'a',
          assignee: {
            type: 'agent',
            id: 'agent_1',
            name: 'Build bot',
            avatar: null,
            deleted: true,
          },
        }),
        issue({
          id: 'b',
          assignee: {
            type: 'user',
            id: 'outside_team',
            name: 'Outside team',
            avatar: null,
            deleted: false,
          },
        }),
        issue({ id: 'c', assignee: null }),
      ],
      'assignee',
      context,
      options,
    );

    expect(groups.map((group) => [group.id, group.title])).toEqual([
      ['none', 'No assignee'],
      ['agent:agent_1', 'Build bot (Agent) (Deleted)'],
      ['outside_team', 'Outside team'],
    ]);
    expect(groups.find((group) => group.id === 'none')?.issues.map((row) => row.id)).toEqual(['c']);
  });

  it('lists priorities urgent first and no priority last', () => {
    const groups = groupIssues(
      [
        issue({ id: 'a', priority: 0 }),
        issue({ id: 'b', priority: 4 }),
        issue({ id: 'c', priority: 1 }),
      ],
      'priority',
      context,
      options,
    );
    expect(groups.map((group) => group.title)).toEqual(['Urgent', 'Low', 'No priority']);
  });

  it('shows a multi labelled issue under every label it carries', () => {
    const groups = groupIssues(
      [issue({ id: 'a', labelIds: ['label_bug', 'label_perf'] }), issue({ id: 'b' })],
      'label',
      context,
      options,
    );
    expect(groups.map((group) => group.title)).toEqual(['Bug', 'Performance', 'No label']);
    expect(groups.map((group) => group.issues.length)).toEqual([1, 1, 1]);
  });

  it('collapses everything into one group when grouping is off', () => {
    const groups = groupIssues([issue({ id: 'a' }), issue({ id: 'b' })], 'none', context, options);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.issues).toHaveLength(2);
  });

  it('keeps the server order unless the ordering is manual', () => {
    const rows = [issue({ id: 'a', sortOrder: 4096 }), issue({ id: 'b', sortOrder: 1 })];
    expect(
      groupIssues(rows, 'none', context, {
        showEmptyGroups: false,
        ordering: 'manual',
      })[0]?.issues.map((entry) => entry.id),
    ).toEqual(['b', 'a']);
    expect(
      groupIssues(rows, 'none', context, {
        showEmptyGroups: false,
        ordering: 'priority',
      })[0]?.issues.map((entry) => entry.id),
    ).toEqual(['a', 'b']);
  });

  describe('the done column under manual ordering', () => {
    const doneContext: GroupContext = {
      ...context,
      states: [
        ...context.states,
        {
          id: 'state_done',
          teamId: 'team_1',
          name: 'Done',
          category: 'completed',
          color: '#4c9a6a',
          position: 2,
        },
      ],
    };
    const rows = [
      issue({
        id: 'old',
        sortOrder: 1,
        completedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }),
      issue({
        id: 'new',
        sortOrder: 2,
        completedAt: '2026-03-01T00:00:00.000Z',
        updatedAt: '2026-03-01T00:00:00.000Z',
      }),
      issue({
        id: 'mid',
        sortOrder: 3,
        completedAt: '2026-02-01T00:00:00.000Z',
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
    ];
    const done = rows.map((row) => ({ ...row, stateId: 'state_done' }));
    const todo = rows.map((row) => ({ ...row, id: `todo_${row.id}` }));

    function columns(sortDoneByCompleted: boolean) {
      return groupIssues([...todo, ...done], 'state', doneContext, {
        ...options,
        sortDoneByCompleted,
      });
    }

    it('lists the most recently completed issue first and leaves other columns manual', () => {
      const [todoGroup, doneGroup] = columns(true);
      expect(doneGroup?.ordering).toBe('completed');
      expect(doneGroup?.issues.map((entry) => entry.id)).toEqual(['new', 'mid', 'old']);
      expect(todoGroup?.ordering).toBe('manual');
      expect(todoGroup?.issues.map((entry) => entry.id)).toEqual([
        'todo_old',
        'todo_new',
        'todo_mid',
      ]);
    });

    it('keeps the manual order when the toggle is off', () => {
      const doneGroup = columns(false)[1];
      expect(doneGroup?.ordering).toBe('manual');
      expect(doneGroup?.issues.map((entry) => entry.id)).toEqual(['old', 'new', 'mid']);
    });

    it('carries the done order into sub groups', () => {
      const doneGroup = groupIssues(done, 'state', doneContext, {
        ...options,
        sortDoneByCompleted: true,
        subGroupBy: 'priority',
      })[0];
      expect(doneGroup?.subGroups[0]?.issues.map((entry) => entry.id)).toEqual([
        'new',
        'mid',
        'old',
      ]);
    });
  });

  it('drops empty groups unless they are asked for', () => {
    expect(groupIssues([], 'state', context, options)).toEqual([]);
    expect(
      groupIssues([], 'state', context, { showEmptyGroups: true, ordering: 'manual' }),
    ).toHaveLength(1);
  });
});

describe('sub grouping', () => {
  it('splits each group into ordered sub groups', () => {
    const groups = groupIssues(
      [
        issue({ id: 'a', priority: 1, labelIds: ['label_bug'] }),
        issue({ id: 'b', priority: 1 }),
        issue({ id: 'c', priority: 4, labelIds: ['label_perf'] }),
      ],
      'priority',
      context,
      { ...options, subGroupBy: 'label' },
    );

    expect(groups.map((group) => group.title)).toEqual(['Urgent', 'Low']);
    expect(groups[0]?.subGroups.map((sub) => sub.title)).toEqual(['Bug', 'No label']);
    expect(groups[1]?.subGroups.map((sub) => sub.title)).toEqual(['Performance']);
  });

  it('leaves sub groups empty when sub grouping is off or equals the grouping', () => {
    const rows = [issue({ id: 'a', priority: 1 })];
    expect(groupIssues(rows, 'priority', context, options)[0]?.subGroups).toEqual([]);
    expect(
      groupIssues(rows, 'priority', context, { ...options, subGroupBy: 'priority' })[0]?.subGroups,
    ).toEqual([]);
  });

  it('groups by creator and by estimate', () => {
    expect(groupKeysOf(issue({ creatorId: 'user_9' }), 'creator')).toEqual(['user_9']);
    expect(groupKeysOf(issue({ estimate: 5 }), 'estimate')).toEqual(['5']);
    expect(groupKeysOf(issue({ estimate: null }), 'estimate')).toEqual(['none']);
  });
});
