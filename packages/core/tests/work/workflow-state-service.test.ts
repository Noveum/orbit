import { beforeEach, describe, expect, it } from 'bun:test';
import { db } from '@orbit/db';
import { conditionsOf, inCondition, VIRTUAL_VIEW_IDS } from '@orbit/shared/filters';
import { createTeam } from '../../src/org/team-service.ts';
import {
  addMember,
  createWorkspace,
  resetDatabase,
  stateNamed,
  type Workspace,
} from '../../src/test-support.ts';
import { createIssue, getIssue } from '../../src/work/issue-service.ts';
import { createLabel, deleteLabel, listLabels, updateLabel } from '../../src/work/label-service.ts';
import type { ViewRecord } from '../../src/work/view-service.ts';
import {
  createView,
  deleteView,
  listViews,
  setViewFavorite,
  updateView,
} from '../../src/work/view-service.ts';
import {
  createWorkflowState,
  DEFAULT_WORKFLOW_STATES,
  defaultStateFor,
  deleteWorkflowState,
  listWorkflowStates,
  reorderWorkflowStates,
  updateWorkflowState,
} from '../../src/work/workflow-state-service.ts';

let workspace: Workspace;

beforeEach(async () => {
  await resetDatabase();
  workspace = await createWorkspace('Nova');
});

describe('workflow states', () => {
  it('lists the bootstrap states in position order', async () => {
    const states = await listWorkflowStates(workspace.admin, workspace.teamId);
    expect(states.map((state) => state.name)).toEqual(
      DEFAULT_WORKFLOW_STATES.map((state) => state.name),
    );
    expect(states.map((state) => state.category)).toEqual(
      DEFAULT_WORKFLOW_STATES.map((state) => state.category),
    );
  });

  it('resolves a default state for a category', async () => {
    const started = await defaultStateFor(db, workspace.teamId, 'started');
    expect(started?.name).toBe('In Progress');
  });

  it('creates, updates, and reorders states', async () => {
    const created = await createWorkflowState(workspace.admin, {
      teamId: workspace.teamId,
      name: 'Blocked',
      category: 'started',
      color: '#EF4444',
    });
    expect(created.state.position).toBe(DEFAULT_WORKFLOW_STATES.length);
    expect(created.actions[0]?.model).toBe('workflow_state');

    const renamed = await updateWorkflowState(workspace.admin, created.state.id, {
      name: 'On hold',
    });
    expect(renamed.state.name).toBe('On hold');
    expect(renamed.state.category).toBe('started');

    const ids = (await listWorkflowStates(workspace.admin, workspace.teamId))
      .map((state) => state.id)
      .reverse();
    const reordered = await reorderWorkflowStates(workspace.admin, {
      teamId: workspace.teamId,
      stateIds: ids,
    });
    expect(reordered.states).toHaveLength(DEFAULT_WORKFLOW_STATES.length + 1);
    const after = await listWorkflowStates(workspace.admin, workspace.teamId);
    expect(after.map((state) => state.id)).toEqual(ids);
  });

  it('refuses to delete a state that still holds issues', async () => {
    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Parked',
      stateId: stateNamed(workspace, 'Todo').id,
    });
    await expect(
      deleteWorkflowState(workspace.admin, stateNamed(workspace, 'Todo').id),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('deletes an empty state', async () => {
    const actions = await deleteWorkflowState(workspace.admin, stateNamed(workspace, 'Triage').id);
    expect(actions[0]?.action).toBe('delete');
    expect(await listWorkflowStates(workspace.admin, workspace.teamId)).toHaveLength(
      DEFAULT_WORKFLOW_STATES.length - 1,
    );
  });

  it('refuses a contributor', async () => {
    const { principal } = await addMember(workspace, 'contributor');
    await expect(
      createWorkflowState(principal, {
        teamId: workspace.teamId,
        name: 'Nope',
        category: 'started',
        color: '#EF4444',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('lets a member manage workflow states without completing their issues', async () => {
    const { principal } = await addMember(workspace, 'member');
    const todo = stateNamed(workspace, 'Todo');
    const done = stateNamed(workspace, 'Done');
    const issue = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Awaiting review',
      stateId: todo.id,
    });

    await expect(
      updateWorkflowState(principal, todo.id, { category: 'completed' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      deleteWorkflowState(principal, todo.id, { moveToStateId: done.id }),
    ).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(
      (await listWorkflowStates(workspace.admin, workspace.teamId)).map((state) => state.id),
    ).toContain(todo.id);
    expect((await getIssue(workspace.admin, issue.issue.id)).stateId).toBe(todo.id);
  });
});

describe('labels', () => {
  it('creates, updates, lists, and deletes', async () => {
    const created = await createLabel(workspace.admin, { name: 'Regression', color: '#EF4444' });
    expect(created.label.teamId).toBeNull();

    const scoped = await updateLabel(workspace.admin, created.label.id, {
      teamId: workspace.teamId,
    });
    expect(scoped.label.teamId).toBe(workspace.teamId);
    expect(scoped.label.name).toBe('Regression');

    const all = await listLabels(workspace.admin);
    expect(all.some((label) => label.name === 'Regression')).toBe(true);

    await deleteLabel(workspace.admin, created.label.id);
    expect((await listLabels(workspace.admin)).some((l) => l.name === 'Regression')).toBe(false);
  });
});

describe('views', () => {
  it('creates a private view, updates it, and hides it from others', async () => {
    const created = await createView(workspace.admin, {
      name: 'My work',
      filter: {
        filter: { kind: 'group', combinator: 'and', children: [inCondition('assignee', ['x'])] },
        groupBy: 'state',
      },
    });
    expect(created.view.shared).toBe(false);
    expect(created.view.layout).toBe('list');
    expect(created.view.virtual).toBe(false);

    const updated = await updateView(workspace.admin, created.view.id, {
      filter: { ...created.view.state, layout: 'board' },
    });
    expect(updated.view.layout).toBe('board');
    expect(updated.view.name).toBe('My work');
    expect(updated.view.groupBy).toBe('state');

    const { principal } = await addMember(workspace, 'member');
    expect(saved(await listViews(principal))).toHaveLength(0);

    await updateView(workspace.admin, created.view.id, {
      filter: { ...created.view.state, layout: 'board', visibility: 'workspace' },
    });
    expect(saved(await listViews(principal))).toHaveLength(1);

    await deleteView(workspace.admin, created.view.id);
    expect(saved(await listViews(workspace.admin))).toHaveLength(0);
  });

  it('injects the four built-in views for every viewer and refuses to change them', async () => {
    const views = await listViews(workspace.admin);
    const builtIn = views.filter((view) => view.virtual);
    expect(builtIn.map((view) => view.id)).toEqual([...VIRTUAL_VIEW_IDS]);

    const assigned = builtIn.find((view) => view.id === 'virtual:assigned');
    expect(
      conditionsOf(assigned?.state.filter ?? { kind: 'group', combinator: 'and', children: [] }),
    ).toEqual([inCondition('assignee', [workspace.admin.userId])]);

    await expect(updateView(workspace.admin, 'virtual:all', { name: 'Nope' })).rejects.toThrow();
    await expect(deleteView(workspace.admin, 'virtual:all')).rejects.toThrow();
  });

  it('stars a view, sorts it first, and refuses to delete a locked one', async () => {
    const plain = await createView(workspace.admin, {
      name: 'Zebra',
      filter: { groupBy: 'state' },
    });
    const locked = await createView(workspace.admin, {
      name: 'Alpha',
      filter: { groupBy: 'state', locked: true },
    });

    await setViewFavorite(workspace.admin, plain.view.id, { favorite: true });
    const starred = saved(await listViews(workspace.admin));
    expect(starred[0]?.name).toBe('Zebra');
    expect(starred[0]?.favorite).toBe(true);

    await expect(deleteView(workspace.admin, locked.view.id)).rejects.toThrow();

    await setViewFavorite(workspace.admin, plain.view.id, { favorite: false });
    expect(saved(await listViews(workspace.admin))[0]?.name).toBe('Alpha');
  });
});

function saved(views: readonly ViewRecord[]): ViewRecord[] {
  return views.filter((view) => !view.virtual);
}

describe('workflow state reads are team scoped', () => {
  it('refuses a team the reader is not on and a team in another workspace', async () => {
    const { team } = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const guest = await addMember(workspace, 'guest', { teamIds: [workspace.teamId] });
    const vega = await createWorkspace('Vega');

    await expect(listWorkflowStates(guest.principal, team.id)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(listWorkflowStates(workspace.admin, vega.teamId)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await listWorkflowStates(guest.principal, workspace.teamId)).not.toHaveLength(0);
  });
});
