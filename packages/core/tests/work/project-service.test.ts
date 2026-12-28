import { beforeEach, describe, expect, it } from 'bun:test';
import { asc, db, eq, schema } from '@orbit/db';
import {
  bindGithubInstallation,
  linkGithubRepository,
  replaceGithubRepositories,
} from '@orbit/services/github';
import { scopes } from '@orbit/shared/events';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { newId } from '../../src/internal.ts';
import { createTeam } from '../../src/org/team-service.ts';
import {
  addMember,
  createWorkspace,
  reaches,
  resetDatabase,
  stateNamed,
  type Workspace,
} from '../../src/test-support.ts';
import { createIssue, getIssue, updateIssue } from '../../src/work/issue-service.ts';
import { createLabel } from '../../src/work/label-service.ts';
import {
  createMilestone,
  listMilestones,
  reorderMilestones,
} from '../../src/work/milestone-service.ts';
import {
  addProjectTeam,
  archiveProject,
  createProject,
  deleteProject,
  duplicateProject,
  getProject,
  listProjects,
  listProjectsForTeams,
  listProjectTeams,
  listProjectUpdates,
  listWorkspaceProjectUpdates,
  postProjectUpdate,
  projectProgress,
  removeProjectTeam,
  updateProject,
} from '../../src/work/project-service.ts';

async function newIssue(
  title: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const { issue } = await createIssue(workspace.admin, {
    teamId: workspace.teamId,
    title,
    ...overrides,
  });
  return issue;
}

let workspace: Workspace;

function databaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url.length === 0) throw new Error('DATABASE_URL is required.');
  return url;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForDatabaseLock(client: ReturnType<typeof postgres>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await client<{ waiting: number }[]>`
      select count(*)::int as waiting
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
    `;
    if ((rows[0]?.waiting ?? 0) > 0) return;
    await pause(10);
  }
  throw new Error('The project mutation did not wait for the project row lock.');
}

beforeEach(async () => {
  await resetDatabase();
  workspace = await createWorkspace('Nova');
});

async function newProject(name = 'Launch') {
  const { project } = await createProject(workspace.admin, {
    name,
    teamIds: [workspace.teamId],
  });
  return project;
}

describe('createProject', () => {
  it('allocates a unique slug and links teams', async () => {
    const first = await newProject();
    const second = await newProject();
    expect(first.slug).toBe('launch');
    expect(second.slug).toBe('launch-2');

    const teams = await listProjectTeams(workspace.admin, first.id);
    expect(teams.map((row) => row.teamId)).toEqual([workspace.teamId]);
  });

  it('refuses a contributor', async () => {
    const { principal } = await addMember(workspace, 'contributor');
    await expect(createProject(principal, { name: 'Nope' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('updateProject', () => {
  it('keeps unspecified fields untouched', async () => {
    const project = await newProject();
    const { project: updated, actions } = await updateProject(workspace.admin, project.id, {
      summary: 'Now with a summary',
    });

    expect(updated.summary).toBe('Now with a summary');
    expect(updated.name).toBe(project.name);
    expect(updated.status).toBe(project.status);
    expect(updated.health).toBe(project.health);
    expect(actions[0]?.scopes).toContain(scopes.project(project.id));

    const teams = await listProjectTeams(workspace.admin, project.id);
    expect(teams).toHaveLength(1);
  });

  it('computes retired reach after a queued team change commits', async () => {
    const other = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const project = await newProject();
    const client = postgres(databaseUrl(), { max: 1, idle_timeout: 5, onnotice: () => undefined });
    await client.unsafe('begin');
    await client`select id from project where id = ${project.id} for update`;
    await client`
      update project_team
      set team_id = ${other.team.id}
      where project_id = ${project.id}
    `;
    const updating = updateProject(workspace.admin, project.id, {
      summary: 'Back with engineering',
      teamIds: [workspace.teamId],
    });
    const outcome = updating.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

    try {
      const first = await Promise.race([
        outcome.then(() => 'settled' as const),
        waitForDatabaseLock(client).then(() => 'locked' as const),
      ]);
      expect(first).toBe('locked');
      await client.unsafe('commit');
      const result = await outcome;
      expect(result.status).toBe('fulfilled');
      expect(
        result.status === 'fulfilled'
          ? result.value.actions.some((action) =>
              action.scopes.includes(scopes.team(other.team.id)),
            )
          : false,
      ).toBe(true);
    } finally {
      await client.unsafe('rollback').catch(() => undefined);
      await outcome;
      await client.end();
    }
  });
});

describe('project teams', () => {
  it('adds and removes a team', async () => {
    const project = await newProject();
    await removeProjectTeam(workspace.admin, project.id, workspace.teamId);
    expect(await listProjectTeams(workspace.admin, project.id)).toHaveLength(0);

    const actions = await addProjectTeam(workspace.admin, project.id, workspace.teamId);
    expect(actions[0]?.scopes).toContain(scopes.team(workspace.teamId));
    expect(await listProjectTeams(workspace.admin, project.id)).toHaveLength(1);
  });

  it('takes the project row lock before adding a team', async () => {
    const project = await newProject();
    const other = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const client = postgres(databaseUrl(), { max: 1, idle_timeout: 5, onnotice: () => undefined });
    await client.unsafe('begin');
    await client`select id from project where id = ${project.id} for no key update`;
    const adding = addProjectTeam(workspace.admin, project.id, other.team.id);
    const outcome = adding.then(
      () => ({ status: 'fulfilled' as const }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

    try {
      const first = await Promise.race([
        outcome.then(() => 'settled' as const),
        waitForDatabaseLock(client).then(() => 'locked' as const),
      ]);
      expect(first).toBe('locked');
      await client.unsafe('commit');
      expect((await outcome).status).toBe('fulfilled');
    } finally {
      await client.unsafe('rollback').catch(() => undefined);
      await outcome;
      await client.end();
    }
  });

  it('takes the project row lock before removing a team', async () => {
    const project = await newProject();
    const client = postgres(databaseUrl(), { max: 1, idle_timeout: 5, onnotice: () => undefined });
    await client.unsafe('begin');
    await client`select id from project where id = ${project.id} for no key update`;
    const removing = removeProjectTeam(workspace.admin, project.id, workspace.teamId);
    const outcome = removing.then(
      () => ({ status: 'fulfilled' as const }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

    try {
      const first = await Promise.race([
        outcome.then(() => 'settled' as const),
        waitForDatabaseLock(client).then(() => 'locked' as const),
      ]);
      expect(first).toBe('locked');
      await client.unsafe('commit');
      expect((await outcome).status).toBe('fulfilled');
    } finally {
      await client.unsafe('rollback').catch(() => undefined);
      await outcome;
      await client.end();
    }
  });
});

describe('postProjectUpdate', () => {
  it('records the update and moves the project health', async () => {
    const project = await newProject();
    const result = await postProjectUpdate(workspace.admin, project.id, {
      health: 'at_risk',
      body: 'Slipping a week.',
    });
    expect(result.update.health).toBe('at_risk');
    expect(result.project.health).toBe('at_risk');
  });
});

describe('projectProgress', () => {
  it('counts scope, started, completed, and per milestone completion', async () => {
    const project = await newProject();
    const { milestone } = await createMilestone(workspace.admin, {
      projectId: project.id,
      name: 'Alpha',
    });

    const inMilestone = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Milestone work',
      projectId: project.id,
      milestoneId: milestone.id,
    });
    const started = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'In flight',
      projectId: project.id,
    });
    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Not started',
      projectId: project.id,
    });

    await updateIssue(workspace.admin, started.issue.id, {
      stateId: stateNamed(workspace, 'In Progress').id,
    });
    await updateIssue(workspace.admin, inMilestone.issue.id, {
      stateId: stateNamed(workspace, 'Done').id,
    });

    const progress = await projectProgress(workspace.admin, project.id);
    expect(progress.scope).toBe(3);
    expect(progress.started).toBe(1);
    expect(progress.completed).toBe(1);
    expect(progress.milestones).toEqual([
      { milestoneId: milestone.id, name: 'Alpha', scope: 1, completed: 1 },
    ]);
  });
});

describe('milestones', () => {
  it('reorders milestones', async () => {
    const project = await newProject();
    const first = await createMilestone(workspace.admin, { projectId: project.id, name: 'One' });
    const second = await createMilestone(workspace.admin, { projectId: project.id, name: 'Two' });

    const { milestones } = await reorderMilestones(workspace.admin, project.id, [
      second.milestone.id,
      first.milestone.id,
    ]);
    expect(milestones.map((row) => row.name)).toEqual(['Two', 'One']);

    const listed = await listMilestones(workspace.admin, project.id);
    expect(listed.map((row) => row.name)).toEqual(['Two', 'One']);
  });

  it('refuses milestones from another project', async () => {
    const project = await newProject();
    const other = await newProject('Other');
    const stray = await createMilestone(workspace.admin, { projectId: other.id, name: 'Stray' });
    await expect(
      reorderMilestones(workspace.admin, project.id, [stray.milestone.id]),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('listProjects', () => {
  it('hides archived projects by default', async () => {
    await newProject();
    expect(await listProjects(workspace.admin)).toHaveLength(1);
  });
});

describe('project scope maths', () => {
  it('leaves cancelled work out of scope so a project can reach a hundred percent', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Apollo',
      teamIds: [workspace.teamId],
    });

    const shipped = await newIssue('Shipped', { projectId: project.id });
    const dropped = await newIssue('Dropped', { projectId: project.id });
    await newIssue('Still going', { projectId: project.id });

    await updateIssue(workspace.admin, shipped.id, {
      stateId: stateNamed(workspace, 'Done').id,
    });
    await updateIssue(workspace.admin, dropped.id, {
      stateId: stateNamed(workspace, 'Canceled').id,
    });

    const progress = await projectProgress(workspace.admin, project.id);

    expect(progress.scope).toBe(2);
    expect(progress.completed).toBe(1);
    expect(progress.canceled).toBe(1);
  });

  it('reaches a hundred percent when everything left is done', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Gemini',
      teamIds: [workspace.teamId],
    });
    const done = await newIssue('Done', { projectId: project.id });
    const dropped = await newIssue('Dropped', { projectId: project.id });
    await updateIssue(workspace.admin, done.id, { stateId: stateNamed(workspace, 'Done').id });
    await updateIssue(workspace.admin, dropped.id, {
      stateId: stateNamed(workspace, 'Canceled').id,
    });

    const progress = await projectProgress(workspace.admin, project.id);
    expect(progress.completed).toBe(progress.scope);
  });

  it('hides a project from a team that does not own it', async () => {
    const other = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const { principal: outsider } = await addMember(workspace, 'member', {
      teamIds: [other.team.id],
    });
    const { project } = await createProject(workspace.admin, {
      name: 'Private work',
      teamIds: [workspace.teamId],
    });

    await expect(projectProgress(outsider, project.id)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('a project stays inside the teams it belongs to', () => {
  it('hides another team’s project from a member, and from every entry point', async () => {
    const other = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const { project } = await createProject(workspace.admin, {
      name: 'Rebrand',
      teamIds: [other.team.id],
    });
    const { principal: engineer } = await addMember(workspace, 'member');

    expect((await listProjects(engineer)).map((row) => row.id)).not.toContain(project.id);
    await expect(getProject(engineer, project.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listProjectUpdates(engineer, project.id)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('still shows a project that belongs to no team in particular', async () => {
    const { project } = await createProject(workspace.admin, { name: 'Company wiki' });
    const { principal: engineer } = await addMember(workspace, 'member');
    expect((await listProjects(engineer)).map((row) => row.id)).toContain(project.id);
  });

  it('refuses a status update written by somebody outside the project teams', async () => {
    const other = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const { project } = await createProject(workspace.admin, {
      name: 'Rebrand',
      teamIds: [other.team.id],
    });
    const { principal: lead } = await addMember(workspace, 'admin');
    const { principal: engineer } = await addMember(workspace, 'member');

    await expect(
      postProjectUpdate(engineer, project.id, { health: 'on_track', body: 'All good.' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      (await postProjectUpdate(lead, project.id, { health: 'on_track', body: 'All good.' })).update
        .body,
    ).toBe('All good.');
  });
});

describe('the payload the client boots from', () => {
  it('shows the newest project updates, not the first ever written', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Long running',
      teamIds: [workspace.teamId],
    });
    for (const week of ['One', 'Two', 'Three', 'Four', 'Five']) {
      await postProjectUpdate(workspace.admin, project.id, {
        health: 'on_track',
        body: `Week ${week}`,
      });
    }

    const latest = await listProjectUpdates(workspace.admin, project.id, 2);

    expect(latest).toHaveLength(2);
    expect(latest[0]?.body).toBe('Week Five');
    expect(latest[1]?.body).toBe('Week Four');
  });

  it('keeps a project that belongs to no team in particular', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Company wiki',
      teamIds: [],
    });

    const forTeams = await listProjectsForTeams(workspace.admin, [workspace.teamId]);

    expect(forTeams.map((row) => row.id)).toContain(project.id);
  });

  it('drops an archived project so it leaves the picker', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Finished work',
      teamIds: [workspace.teamId],
    });
    await archiveProject(workspace.admin, project.id);

    const forTeams = await listProjectsForTeams(workspace.admin, [workspace.teamId]);

    expect(forTeams.map((row) => row.id)).not.toContain(project.id);
  });

  it('still returns the team projects a member can reach', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Team work',
      teamIds: [workspace.teamId],
    });

    const forTeams = await listProjectsForTeams(workspace.admin, [workspace.teamId]);

    expect(forTeams.map((row) => row.id)).toContain(project.id);
  });
});

describe('a project delta reaches only the teams that own the project', () => {
  async function outsider() {
    const { team } = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const { principal } = await addMember(workspace, 'member', {
      name: 'Outsider',
      teamIds: [team.id],
    });
    return principal;
  }

  it('scopes a restricted project to its teams, never to the whole workspace', async () => {
    const stranger = await outsider();
    const { project, actions } = await createProject(workspace.admin, {
      name: 'Restricted',
      teamIds: [workspace.teamId],
    });

    const created = actions[0];
    expect(created?.scopes).toEqual(
      expect.arrayContaining([scopes.team(workspace.teamId), scopes.project(project.id)]),
    );
    expect(created?.scopes).not.toContain(scopes.organization(workspace.organizationId));
    expect(created === undefined ? true : reaches(stranger, created)).toBe(false);
  });

  it('keeps every later restricted project delta away from another team', async () => {
    const stranger = await outsider();
    const { principal: insider } = await addMember(workspace, 'member', {
      name: 'Insider',
      teamIds: [workspace.teamId],
    });
    const { project } = await createProject(workspace.admin, {
      name: 'Restricted',
      teamIds: [workspace.teamId],
    });

    const updated = await updateProject(workspace.admin, project.id, { summary: 'Moving' });
    const posted = await postProjectUpdate(workspace.admin, project.id, {
      health: 'at_risk',
      body: 'Slipping.',
    });
    const archived = await archiveProject(workspace.admin, project.id);
    const removed = await deleteProject(workspace.admin, project.id);

    const emitted = [...updated.actions, ...posted.actions, ...archived.actions, ...removed];
    expect(emitted).toHaveLength(4);
    for (const action of emitted) {
      expect(action.scopes).toContain(scopes.team(workspace.teamId));
      expect(action.scopes).not.toContain(scopes.organization(workspace.organizationId));
      expect(reaches(stranger, action)).toBe(false);
      expect(reaches(insider, action)).toBe(true);
    }
  });

  it('follows the project when its teams change', async () => {
    const stranger = await outsider();
    const { principal: formerOwner } = await addMember(workspace, 'member', {
      name: 'Former owner',
      teamIds: [workspace.teamId],
    });
    const { project } = await createProject(workspace.admin, {
      name: 'Handover',
      teamIds: [workspace.teamId],
    });

    const { actions } = await updateProject(workspace.admin, project.id, {
      teamIds: [...stranger.teamIds],
    });

    const action = actions[0];
    expect(action?.scopes).not.toContain(scopes.organization(workspace.organizationId));
    expect(action === undefined ? false : reaches(stranger, action)).toBe(true);
    expect(action === undefined ? true : reaches(formerOwner, action)).toBe(false);
    expect(actions.some((entry) => reaches(formerOwner, entry))).toBe(true);
    expect(actions[1]?.data).toEqual({ id: project.id });
  });

  it('notifies the whole former workspace audience when a project gains a team', async () => {
    const stranger = await outsider();
    const { principal: formerViewer } = await addMember(workspace, 'member', {
      name: 'Former viewer',
      teamIds: [workspace.teamId],
    });
    const { project } = await createProject(workspace.admin, { name: 'Lockdown' });

    const { actions } = await updateProject(workspace.admin, project.id, {
      teamIds: [...stranger.teamIds],
    });

    const action = actions[0];
    expect(action?.scopes).not.toContain(scopes.organization(workspace.organizationId));
    expect(action === undefined ? false : reaches(stranger, action)).toBe(true);
    expect(action === undefined ? true : reaches(formerViewer, action)).toBe(false);
    expect(actions.some((entry) => reaches(formerViewer, entry))).toBe(true);
    expect(actions[1]?.scopes).toContain(scopes.organization(workspace.organizationId));
    expect(actions[1]?.data).toEqual({ id: project.id });
  });

  it('still reaches a member of another team when the project has no teams', async () => {
    const stranger = await outsider();
    const { project, actions } = await createProject(workspace.admin, { name: 'Company wiki' });

    const created = actions[0];
    expect(created?.scopes).toEqual(
      expect.arrayContaining([
        scopes.organization(workspace.organizationId),
        scopes.project(project.id),
      ]),
    );
    expect(created === undefined ? false : reaches(stranger, created)).toBe(true);

    const { actions: renamed } = await updateProject(workspace.admin, project.id, {
      name: 'Company handbook',
    });
    const update = renamed[0];
    expect(update === undefined ? false : reaches(stranger, update)).toBe(true);
  });
});

describe('deleteProject and watched repositories', () => {
  const INSTALLATION_ID = '151887625';
  const REPOSITORY_ID = '884762793';

  async function connectRepository(): Promise<void> {
    await db.transaction(async (tx) => {
      const installation = await bindGithubInstallation(tx, {
        organizationId: workspace.organizationId,
        connectedById: workspace.adminUser.id,
        account: {
          installationId: INSTALLATION_ID,
          accountLogin: 'Noveum',
          accountId: '192082188',
          accountType: 'Organization',
          repositorySelection: 'all',
          suspended: false,
        },
      });
      await replaceGithubRepositories(tx, {
        installation,
        repositories: [
          {
            repositoryId: REPOSITORY_ID,
            repositoryName: 'Noveum/ai-gateway',
            name: 'ai-gateway',
            ownerLogin: 'Noveum',
            private: true,
            archived: false,
            defaultBranch: 'main',
            htmlUrl: 'https://github.com/Noveum/ai-gateway',
          },
        ],
      });
    });
  }

  async function counts(): Promise<{ links: number; watched: number }> {
    const links = await db
      .select({ id: schema.githubRepositoryLink.id })
      .from(schema.githubRepositoryLink)
      .where(eq(schema.githubRepositoryLink.organizationId, workspace.organizationId));
    const watched = await db
      .select({ id: schema.githubRepositorySync.id })
      .from(schema.githubRepositorySync)
      .where(eq(schema.githubRepositorySync.organizationId, workspace.organizationId));
    return { links: links.length, watched: watched.length };
  }

  async function associate(projectId: string): Promise<void> {
    await db.transaction(async (tx) =>
      linkGithubRepository(tx, {
        organizationId: workspace.organizationId,
        repositoryId: REPOSITORY_ID,
        projectId,
        linkedById: workspace.adminUser.id,
      }),
    );
  }

  it('stops watching a repository whose only project has been deleted', async () => {
    await connectRepository();
    const { project } = await createProject(workspace.admin, { name: 'Gateway' });
    await associate(project.id);
    expect(await counts()).toEqual({ links: 1, watched: 1 });

    await deleteProject(workspace.admin, project.id);

    expect(await counts()).toEqual({ links: 0, watched: 0 });
  });

  it('keeps watching a repository another project still associates', async () => {
    await connectRepository();
    const { project: doomed } = await createProject(workspace.admin, { name: 'Doomed' });
    const { project: kept } = await createProject(workspace.admin, { name: 'Kept' });
    await associate(doomed.id);
    await associate(kept.id);

    await deleteProject(workspace.admin, doomed.id);

    expect(await counts()).toEqual({ links: 1, watched: 1 });
  });
});

describe('listWorkspaceProjectUpdates', () => {
  it('lists the most recent update for each visible project ordered newest first', async () => {
    const { project: alpha } = await createProject(workspace.admin, {
      name: 'Alpha',
      teamIds: [workspace.teamId],
    });
    const { project: beta } = await createProject(workspace.admin, {
      name: 'Beta',
      teamIds: [workspace.teamId],
    });

    await postProjectUpdate(workspace.admin, alpha.id, {
      health: 'on_track',
      body: 'Alpha update 1',
    });
    await postProjectUpdate(workspace.admin, beta.id, {
      health: 'at_risk',
      body: 'Beta update 1',
    });
    await postProjectUpdate(workspace.admin, alpha.id, {
      health: 'off_track',
      body: 'Alpha update 2',
    });

    const updates = await listWorkspaceProjectUpdates(workspace.admin);

    expect(updates).toHaveLength(2);
    expect(updates[0]?.body).toBe('Alpha update 2');
    expect(updates[0]?.projectName).toBe('Alpha');
    expect(updates[0]?.health).toBe('off_track');
    expect(updates[1]?.body).toBe('Beta update 1');
    expect(updates[1]?.projectName).toBe('Beta');
    expect(updates[1]?.health).toBe('at_risk');
  });

  it('hides updates for projects belonging to other teams that the member cannot see', async () => {
    const otherTeam = await createTeam(workspace.admin, { name: 'Design', key: 'DSGN' });
    const { project: secretProject } = await createProject(workspace.admin, {
      name: 'Secret Design',
      teamIds: [otherTeam.team.id],
    });
    const { project: publicProject } = await createProject(workspace.admin, {
      name: 'General Public',
      teamIds: [workspace.teamId],
    });

    await postProjectUpdate(workspace.admin, secretProject.id, {
      health: 'on_track',
      body: 'Secret update',
    });
    await postProjectUpdate(workspace.admin, publicProject.id, {
      health: 'on_track',
      body: 'Public update',
    });

    const { principal: engineer } = await addMember(workspace, 'member');
    const updates = await listWorkspaceProjectUpdates(engineer);

    expect(updates.map((u) => u.projectId)).toContain(publicProject.id);
    expect(updates.map((u) => u.projectId)).not.toContain(secretProject.id);
  });

  it('excludes updates from archived projects', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Soon archived',
      teamIds: [workspace.teamId],
    });
    await postProjectUpdate(workspace.admin, project.id, {
      health: 'on_track',
      body: 'Archived project update',
    });

    await archiveProject(workspace.admin, project.id);

    const updates = await listWorkspaceProjectUpdates(workspace.admin);
    expect(updates.map((u) => u.projectId)).not.toContain(project.id);
  });

  it('enforces workspace isolation', async () => {
    const otherWorkspace = await createWorkspace();
    const { project: otherProject } = await createProject(otherWorkspace.admin, {
      name: 'Other Org Project',
    });
    await postProjectUpdate(otherWorkspace.admin, otherProject.id, {
      health: 'on_track',
      body: 'Other org update',
    });

    const updates = await listWorkspaceProjectUpdates(workspace.admin);
    expect(updates.map((u) => u.projectId)).not.toContain(otherProject.id);
  });
});

describe('duplicateProject', () => {
  it('rolls back copied milestones, issues, and allocated numbers with the caller transaction', async () => {
    const source = await newProject('Rollback source');
    await createMilestone(workspace.admin, { projectId: source.id, name: 'Checkpoint' });
    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      projectId: source.id,
      title: 'Checkpoint issue',
    });
    const [before] = await db
      .select()
      .from(schema.team)
      .where(eq(schema.team.id, workspace.teamId));
    const cancellation = new Error('Cancel the project copy');
    let copiedProjectId: string | undefined;
    const pool = postgres(databaseUrl(), { max: 1 });
    const caller = drizzle({ client: pool, schema, casing: 'snake_case' });
    try {
      await expect(
        caller.transaction(async (tx) => {
          const { project } = await duplicateProject(
            workspace.admin,
            source.id,
            { name: 'Cancelled copy' },
            tx,
          );
          copiedProjectId = project.id;
          const copied = await tx
            .select()
            .from(schema.issue)
            .where(eq(schema.issue.projectId, project.id));
          expect(copied).toHaveLength(1);
          throw cancellation;
        }),
      ).rejects.toBe(cancellation);
    } finally {
      await pool.end();
    }
    expect(copiedProjectId).toBeDefined();
    if (copiedProjectId === undefined)
      throw new Error('The copy did not reach the caller transaction.');
    expect(
      await db.select().from(schema.project).where(eq(schema.project.id, copiedProjectId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.milestone)
        .where(eq(schema.milestone.projectId, copiedProjectId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(schema.issue).where(eq(schema.issue.projectId, copiedProjectId)),
    ).toHaveLength(0);
    const [after] = await db.select().from(schema.team).where(eq(schema.team.id, workspace.teamId));
    expect(after?.issueCounter).toBe(before?.issueCounter);
  });

  it('copies a canonical Agent assignee and reports it in the issue delta', async () => {
    const source = await newProject('Agent source');
    const agentId = newId();
    await db.insert(schema.agentIdentity).values({
      id: agentId,
      organizationId: workspace.organizationId,
      ownerUserId: workspace.admin.userId,
      name: 'Planning agent',
      ownerNameSnapshot: workspace.adminUser.name,
      clientNameSnapshot: 'Project planner',
    });
    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      projectId: source.id,
      title: 'Agent task',
      assigneeAgentId: agentId,
    });
    const { project, actions } = await duplicateProject(workspace.admin, source.id);
    const [copied] = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, project.id));
    expect(copied).toMatchObject({
      assigneeId: null,
      assigneeUserId: null,
      assigneeAgentId: agentId,
      ownerUserId: workspace.admin.userId,
    });
    const action = actions.find((entry) => entry.model === 'issue' && entry.modelId === copied?.id);
    expect(action?.data['assigneeAgentId']).toBe(agentId);
    expect(action?.actor).toMatchObject({ type: 'user', id: workspace.admin.userId });
  });

  it('rejects another Human agent assignment and leaves no partial project copy', async () => {
    const source = await newProject('Other Agent source');
    const { principal: owner, user } = await addMember(workspace, 'member', {
      name: 'Agent owner',
    });
    const agentId = newId();
    await db.insert(schema.agentIdentity).values({
      id: agentId,
      organizationId: workspace.organizationId,
      ownerUserId: owner.userId,
      name: 'Private personal agent',
      ownerNameSnapshot: user.name,
      clientNameSnapshot: 'Project planner',
    });
    const issue = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      projectId: source.id,
      title: 'Other owner task',
    });
    await db
      .update(schema.issue)
      .set({ assigneeAgentId: agentId, ownerUserId: owner.userId })
      .where(eq(schema.issue.id, issue.issue.id));
    await expect(
      duplicateProject(workspace.admin, source.id, { name: 'Unauthorized Agent copy' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(
      await db
        .select()
        .from(schema.project)
        .where(eq(schema.project.name, 'Unauthorized Agent copy')),
    ).toHaveLength(0);
  });

  it('refuses to copy unreadable issues from a project shared with another team', async () => {
    const { team: restricted } = await createTeam(workspace.admin, {
      name: 'Restricted',
      key: 'SEC',
    });
    const { project: source } = await createProject(workspace.admin, {
      name: 'Shared project',
      teamIds: [workspace.teamId, restricted.id],
    });
    const { issue: secret } = await createIssue(workspace.admin, {
      teamId: restricted.id,
      title: 'Confidential issue',
      description: 'Restricted planning details',
      projectId: source.id,
    });
    const { principal } = await addMember(workspace, 'member', { teamIds: [workspace.teamId] });
    await expect(getIssue(principal, secret.identifier)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      duplicateProject(principal, source.id, {
        name: 'Forbidden copy',
        teamIds: [workspace.teamId],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const copies = await db
      .select()
      .from(schema.project)
      .where(eq(schema.project.name, 'Forbidden copy'));
    expect(copies).toHaveLength(0);
    const { project: metadataOnly } = await duplicateProject(principal, source.id, {
      teamIds: [workspace.teamId],
      includeIssues: false,
    });
    const issues = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, metadataOnly.id));
    expect(issues).toHaveLength(0);
  });

  for (const destination of ['same team', 'another team'] as const) {
    it(`preserves manual sibling and hierarchy order with new ranks in ${destination}`, async () => {
      const source = await newProject();
      const { issue: parent } = await createIssue(workspace.admin, {
        teamId: workspace.teamId,
        title: 'Parent',
        projectId: source.id,
      });
      const { issue: child } = await createIssue(workspace.admin, {
        teamId: workspace.teamId,
        title: 'Child',
        projectId: source.id,
        parentId: parent.id,
      });
      const { issue: sibling } = await createIssue(workspace.admin, {
        teamId: workspace.teamId,
        title: 'Sibling',
        projectId: source.id,
      });
      for (const [row, sortOrder] of [
        [parent, 300],
        [child, 100],
        [sibling, 200],
      ] as const) {
        await db.update(schema.issue).set({ sortOrder }).where(eq(schema.issue.id, row.id));
      }
      const targetTeamId =
        destination === 'same team'
          ? workspace.teamId
          : (await createTeam(workspace.admin, { name: 'Target', key: 'TGT' })).team.id;
      const { issue: existingTarget } = await createIssue(workspace.admin, {
        teamId: targetTeamId,
        title: 'Existing target issue',
      });
      if (destination === 'another team') {
        await db
          .update(schema.issue)
          .set({ sortOrder: 100 })
          .where(eq(schema.issue.id, existingTarget.id));
      }
      const existing = await db
        .select()
        .from(schema.issue)
        .where(eq(schema.issue.teamId, targetTeamId));
      const { project: copy, actions } = await duplicateProject(workspace.admin, source.id, {
        teamIds: [targetTeamId],
      });
      const copied = await db
        .select()
        .from(schema.issue)
        .where(eq(schema.issue.projectId, copy.id))
        .orderBy(asc(schema.issue.sortOrder));
      expect(copied.map((row) => row.title)).toEqual(['Child', 'Sibling', 'Parent']);
      expect(copied.find((row) => row.title === 'Child')?.parentId).toBe(
        copied.find((row) => row.title === 'Parent')?.id,
      );
      for (const row of copied) {
        expect(
          existing.some(
            (entry) => entry.stateId === row.stateId && entry.sortOrder === row.sortOrder,
          ),
        ).toBe(false);
        expect(
          actions.find((action) => action.model === 'issue' && action.modelId === row.id)?.data[
            'sortOrder'
          ],
        ).toBe(row.sortOrder);
      }
      for (const row of existing) {
        const [unchanged] = await db.select().from(schema.issue).where(eq(schema.issue.id, row.id));
        expect(unchanged?.sortOrder).toBe(row.sortOrder);
      }
    });
  }

  it('duplicates a project with shifted dates, milestones, and issues', async () => {
    const { project: source } = await createProject(workspace.admin, {
      name: 'Q1 Launch',
      summary: 'Launch project',
      description: 'Full description',
      startDate: '2025-01-01',
      targetDate: '2025-01-31',
      teamIds: [workspace.teamId],
    });

    const { milestone: sourceMilestone } = await createMilestone(workspace.admin, {
      projectId: source.id,
      name: 'Beta Release',
      description: 'Ship beta',
      targetDate: '2025-01-15',
    });

    const { issue: sourceIssue } = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Setup staging',
      projectId: source.id,
      milestoneId: sourceMilestone.id,
      dueDate: '2025-01-20',
    });

    const { project: copy, actions } = await duplicateProject(workspace.admin, source.id, {
      name: 'Q2 Launch',
      shiftDays: 14,
      includeIssues: true,
    });

    expect(copy.id).not.toBe(source.id);
    expect(copy.name).toBe('Q2 Launch');
    expect(copy.startDate).toBe('2025-01-15');
    expect(copy.targetDate).toBe('2025-02-14');

    const copyMilestones = await listMilestones(workspace.admin, copy.id);
    expect(copyMilestones).toHaveLength(1);
    const [copyMilestone] = copyMilestones;
    expect(copyMilestone?.id).not.toBe(sourceMilestone.id);
    expect(copyMilestone?.name).toBe('Beta Release');
    expect(copyMilestone?.targetDate).toBe('2025-01-29');

    const copyIssues = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, copy.id));
    expect(copyIssues).toHaveLength(1);
    const [copyIssue] = copyIssues;
    expect(copyIssue?.id).not.toBe(sourceIssue.id);
    expect(copyIssue?.title).toBe('Setup staging');
    expect(copyIssue?.dueDate).toBe('2025-02-03');
    expect(copyIssue?.milestoneId).toBe(copyMilestone?.id);

    expect(actions.some((a) => a.model === 'project' && a.modelId === copy.id)).toBe(true);
    expect(actions.some((a) => a.model === 'milestone' && a.modelId === copyMilestone?.id)).toBe(
      true,
    );
    expect(actions.some((a) => a.model === 'issue' && a.modelId === copyIssue?.id)).toBe(true);
  });

  it('covers missing dates by leaving them null', async () => {
    const { project: source } = await createProject(workspace.admin, {
      name: 'Undated Work',
      teamIds: [workspace.teamId],
    });

    const { milestone: sourceMilestone } = await createMilestone(workspace.admin, {
      projectId: source.id,
      name: 'Milestone without date',
    });

    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Undated issue',
      projectId: source.id,
      milestoneId: sourceMilestone.id,
    });

    const { project: copy } = await duplicateProject(workspace.admin, source.id, {
      shiftDays: 30,
      includeIssues: true,
    });

    expect(copy.startDate).toBeNull();
    expect(copy.targetDate).toBeNull();

    const [copyMilestone] = await listMilestones(workspace.admin, copy.id);
    expect(copyMilestone?.targetDate).toBeNull();

    const [copyIssue] = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, copy.id));
    expect(copyIssue?.dueDate).toBeNull();
  });

  it('covers optional issues when includeIssues is false', async () => {
    const { project: source } = await createProject(workspace.admin, {
      name: 'Template Project',
      teamIds: [workspace.teamId],
    });

    await createMilestone(workspace.admin, {
      projectId: source.id,
      name: 'Phase 1',
    });

    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Discarded issue',
      projectId: source.id,
    });

    const { project: copy } = await duplicateProject(workspace.admin, source.id, {
      includeIssues: false,
    });

    const copyMilestones = await listMilestones(workspace.admin, copy.id);
    expect(copyMilestones).toHaveLength(1);

    const copyIssues = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, copy.id));
    expect(copyIssues).toHaveLength(0);
  });

  it('preserves sub-issue parent relationships in the duplicated project', async () => {
    const { project: source } = await createProject(workspace.admin, {
      name: 'Epic Project',
      teamIds: [workspace.teamId],
    });

    const { issue: parent } = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Parent issue',
      projectId: source.id,
    });

    await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Sub issue',
      projectId: source.id,
      parentId: parent.id,
    });

    const { project: copy } = await duplicateProject(workspace.admin, source.id);

    const copyIssues = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, copy.id));
    expect(copyIssues).toHaveLength(2);

    const copyParent = copyIssues.find((i) => i.title === 'Parent issue');
    const copyChild = copyIssues.find((i) => i.title === 'Sub issue');
    expect(copyParent).toBeDefined();
    expect(copyChild).toBeDefined();
    expect(copyParent?.parentId).toBeNull();
    expect(copyChild?.parentId).toBe(copyParent?.id);
    expect(copyChild?.parentId).not.toBe(parent.id);
  });

  it('omits team-scoped labels and reviewers when duplicated issues are reassigned to another team', async () => {
    const otherTeam = await createTeam(workspace.admin, { name: 'Operations', key: 'OPS' });
    const { project: source } = await createProject(workspace.admin, {
      name: 'Ops Migration',
      teamIds: [workspace.teamId],
    });
    const { label } = await createLabel(workspace.admin, {
      teamId: workspace.teamId,
      name: 'Source team label',
      color: '#bb3344',
    });
    const { user: reviewer } = await addMember(workspace, 'member', { name: 'Source reviewer' });
    const { issue: sourceIssue } = await createIssue(workspace.admin, {
      teamId: workspace.teamId,
      title: 'Migrate logs',
      projectId: source.id,
      assigneeId: null,
      labelIds: [label.id],
      reviewerIds: [reviewer.id],
    });
    expect(
      await db
        .select({ labelId: schema.issueLabel.labelId })
        .from(schema.issueLabel)
        .where(eq(schema.issueLabel.issueId, sourceIssue.id)),
    ).toEqual([{ labelId: label.id }]);
    expect(
      await db
        .select({ userId: schema.issueReviewer.userId })
        .from(schema.issueReviewer)
        .where(eq(schema.issueReviewer.issueId, sourceIssue.id)),
    ).toEqual([{ userId: reviewer.id }]);

    const { project: copy, actions } = await duplicateProject(workspace.admin, source.id, {
      teamIds: [otherTeam.team.id],
    });

    const [copyIssue] = await db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.projectId, copy.id));
    if (copyIssue === undefined) throw new Error('The copied issue is missing.');
    expect(copyIssue.teamId).toBe(otherTeam.team.id);
    expect(
      await db.select().from(schema.issueLabel).where(eq(schema.issueLabel.issueId, copyIssue.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.issueReviewer)
        .where(eq(schema.issueReviewer.issueId, copyIssue.id)),
    ).toHaveLength(0);
    const action = actions.find(
      (entry) => entry.model === 'issue' && entry.modelId === copyIssue.id,
    );
    expect(action?.data['labelIds']).toEqual([]);
    expect(action?.data['reviewerIds']).toEqual([]);
  });

  it('refuses cross-workspace duplication', async () => {
    const otherWorkspace = await createWorkspace('Other');
    const { project: otherProject } = await createProject(otherWorkspace.admin, {
      name: 'Other Org Project',
    });

    let error: unknown;
    try {
      await duplicateProject(workspace.admin, otherProject.id);
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: 'not_found' });
  });

  it('refuses duplication targeting teams from another workspace', async () => {
    const project = await newProject();
    const otherWorkspace = await createWorkspace('OtherTeam');

    let error: unknown;
    try {
      await duplicateProject(workspace.admin, project.id, {
        teamIds: [otherWorkspace.teamId],
      });
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: 'not_found' });
  });

  it('refuses duplication if caller lacks project:manage permission', async () => {
    const project = await newProject();
    const { principal: contributor } = await addMember(workspace, 'contributor');

    await expect(duplicateProject(contributor, project.id)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('allocates unique copy name when name is omitted', async () => {
    const project = await newProject('Platform');
    const { project: copy } = await duplicateProject(workspace.admin, project.id);

    expect(copy.name).toBe('Platform (copy)');
    expect(copy.slug).toMatch(/^platform-copy/);
  });
});

describe('project agent instructions', () => {
  it('creates and updates a project with instructions', async () => {
    const { project } = await createProject(workspace.admin, {
      name: 'Agent Project Instructions',
      instructions: 'Deliver MVP with full test coverage.',
    });
    expect(project.instructions).toBe('Deliver MVP with full test coverage.');

    const updated = await updateProject(workspace.admin, project.id, {
      instructions: 'Follow release checklist before shipping.',
    });
    expect(updated.project.instructions).toBe('Follow release checklist before shipping.');
  });
  it('preserves project instructions in the duplicate, stored row, and realtime action', async () => {
    const instructions = 'Run the release checks.\nKeep the deployment checklist current.';
    const { project: source } = await createProject(workspace.admin, {
      name: 'Project with copy instructions',
      instructions,
    });
    const { project: copy, actions } = await duplicateProject(workspace.admin, source.id, {
      includeIssues: false,
    });

    expect(copy.instructions).toBe(instructions);
    const [stored] = await db
      .select({ instructions: schema.project.instructions })
      .from(schema.project)
      .where(eq(schema.project.id, copy.id));
    expect(stored?.instructions).toBe(instructions);
    const inserted = actions.find(
      (action) => action.model === 'project' && action.modelId === copy.id,
    );
    expect(inserted?.data['instructions']).toBe(instructions);
  });
});
