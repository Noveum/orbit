import { describe, expect, it } from 'bun:test';
import type { OrgRole } from '../../src/constants/index.ts';
import { DomainError } from '../../src/errors/index.ts';
import {
  assertCan,
  assertInTeam,
  atLeast,
  can,
  canAssignRole,
  canSetIssueStatus,
  isInTeam,
  type Principal,
  permissionsFor,
  teamScope,
} from '../../src/policy/index.ts';

function principal(role: OrgRole, teamIds: string[] = ['team_eng']): Principal {
  return { userId: 'user_1', organizationId: 'org_1', role, teamIds };
}

describe('a role the code does not recognise', () => {
  it('grants nothing rather than throwing when the permissions are read', () => {
    expect(permissionsFor('nonsense' as never)).toEqual([]);
  });

  it('grants nothing for a role that names something every object inherits', () => {
    for (const role of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(permissionsFor(role as never)).toEqual([]);
      expect(
        can({ userId: 'u1', organizationId: 'o1', role, teamIds: [] } as never, 'issue:read'),
      ).toBe(false);
    }
  });

  it('answers no to every permission rather than crashing the surface asking', () => {
    const principal = { userId: 'u1', organizationId: 'o1', role: 'nonsense', teamIds: [] };

    expect(can(principal as never, 'issue:delete')).toBe(false);
    expect(can(principal as never, 'issue:read')).toBe(false);
  });
});

describe('permissionsFor', () => {
  it('allows every workspace role to read analytics', () => {
    for (const role of ['guest', 'contributor', 'member', 'admin'] as const) {
      expect(permissionsFor(role)).toContain('analytics:read');
    }
  });

  it('widens monotonically from guest to admin', () => {
    const guest = permissionsFor('guest');
    const contributor = permissionsFor('contributor');
    const member = permissionsFor('member');
    const admin = permissionsFor('admin');

    for (const permission of guest) expect(contributor).toContain(permission);
    for (const permission of contributor) expect(member).toContain(permission);
    for (const permission of member) expect(admin).toContain(permission);
    expect(admin.length).toBeGreaterThan(guest.length);
  });
});

describe('can', () => {
  it('lets a guest read but not create issues', () => {
    expect(can(principal('guest'), 'issue:read')).toBe(true);
    expect(can(principal('guest'), 'issue:create')).toBe(false);
  });

  it('lets a contributor update issues but reserves creation and deletion for admins', () => {
    expect(can(principal('contributor'), 'issue:create')).toBe(false);
    expect(can(principal('contributor'), 'issue:update')).toBe(true);
    expect(can(principal('contributor'), 'issue:delete')).toBe(false);
  });

  it('lets a member manage workflow but reserves issue creation and deletion for admins', () => {
    expect(can(principal('member'), 'issue:create')).toBe(false);
    expect(can(principal('member'), 'issue:delete')).toBe(false);
    expect(can(principal('member'), 'workflow:manage')).toBe(true);
    expect(can(principal('member'), 'org:manage')).toBe(false);
  });

  it('allows all roles to change status but only admins to set a completed status', () => {
    for (const role of ['guest', 'contributor', 'member', 'admin'] as const) {
      expect(can(principal(role), 'issue:status:update')).toBe(true);
      expect(canSetIssueStatus(role, 'started')).toBe(true);
      expect(canSetIssueStatus(role, 'completed')).toBe(role === 'admin');
    }
    expect(can(principal('admin'), 'issue:content:update')).toBe(true);
    expect(can(principal('member'), 'issue:content:update')).toBe(false);
  });

  it('lets an admin manage the organization and its teams', () => {
    expect(can(principal('admin'), 'org:manage')).toBe(true);
    expect(can(principal('admin'), 'team:manage')).toBe(true);
  });

  it('reserves permanent workspace deletion for administrators', () => {
    expect(can(principal('admin'), 'org:delete')).toBe(true);
    expect(can(principal('member'), 'org:delete')).toBe(false);
    expect(can(principal('contributor'), 'org:delete')).toBe(false);
    expect(can(principal('guest'), 'org:delete')).toBe(false);
  });

  it('reserves AI provider management for administrators', () => {
    expect(can(principal('admin'), 'ai:manage')).toBe(true);
    expect(can(principal('member'), 'ai:manage')).toBe(false);
    expect(can(principal('contributor'), 'ai:manage')).toBe(false);
    expect(can(principal('guest'), 'ai:manage')).toBe(false);
  });

  it('reports no capability that no route enforces', () => {
    const retired = ['attachment:delete', 'agent:delegate', 'audit:read'];
    for (const permission of retired) expect(permissionsFor('admin')).not.toContain(permission);
  });
});

describe('assertCan', () => {
  it('throws a forbidden domain error when denied', () => {
    let thrown: unknown;
    try {
      assertCan(principal('guest'), 'issue:delete');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect((thrown as DomainError).code).toBe('forbidden');
    expect((thrown as DomainError).status).toBe(403);
  });

  it('stays silent when allowed', () => {
    expect(() => {
      assertCan(principal('admin'), 'issue:delete');
    }).not.toThrow();
  });
});

describe('team membership', () => {
  const team = (id: string, organizationId = 'org_1') => ({ id, organizationId });

  it('accepts a member of the team', () => {
    expect(isInTeam(principal('member', ['team_eng']), team('team_eng'))).toBe(true);
  });

  it('rejects a non member', () => {
    expect(isInTeam(principal('member', ['team_eng']), team('team_des'))).toBe(false);
    expect(() => {
      assertInTeam(principal('member', ['team_eng']), team('team_des'));
    }).toThrow(DomainError);
  });

  it('treats admins as members of every team in their own organization', () => {
    expect(isInTeam(principal('admin', []), team('team_anything'))).toBe(true);
  });

  it('never lets an admin reach a team in another organization', () => {
    const outsider = team('team_anything', 'org_2');
    expect(isInTeam(principal('admin', ['team_anything']), outsider)).toBe(false);
    let thrown: unknown;
    try {
      assertInTeam(principal('admin', []), outsider);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as DomainError).code).toBe('not_found');
  });

  it('reports a team scope from any row that carries one', () => {
    expect(teamScope({ teamId: 'team_eng', organizationId: 'org_1' })).toEqual({
      id: 'team_eng',
      organizationId: 'org_1',
    });
  });
});

describe('role comparison', () => {
  it('ranks roles', () => {
    expect(atLeast('admin', 'member')).toBe(true);
    expect(atLeast('contributor', 'member')).toBe(false);
    expect(atLeast('member', 'member')).toBe(true);
  });

  it('only lets admins assign roles', () => {
    expect(canAssignRole('admin', 'member')).toBe(true);
    expect(canAssignRole('member', 'guest')).toBe(false);
  });
});
