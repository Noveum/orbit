# Role permissions for tasks

Orbit has four workspace roles: Guest, Contributor, Member, and Admin. There is
no Manager role. These rules apply to task creation and updates from the UI,
API, MCP tools, and other features.

## Task permission matrix

| Permission | Guest | Contributor | Member | Admin |
| --- | --- | --- | --- | --- |
| Create a task | No | No | No | Yes |
| Delete a task | No | No | No | Yes |
| Edit task title or description | No | No | No | Yes |
| Edit other task fields | No | Yes | Yes | Yes |
| Change status to a non-completed status | Yes | Yes | Yes | Yes |
| Change status to a completed status, including Done | No | No | No | Yes |
| Create or link a subtask | No | No | No | Yes |
| Comment or react | Yes | Yes | Yes | Yes |

Members can manage workflow states, but cannot use that access to move existing
tasks into a completed category. A workflow state is considered completed by
its category, so this also covers custom states named something other than
Done.

## Requirements for new task-creation features

When adding a surface that creates tasks, subtasks, or copied tasks:

1. Check `issue:create` through the shared policy for the UI affordance. Do not
   add role-name checks or a second permission matrix in the component.
2. Enforce authorization on the server through the core issue service. UI
   visibility is not an authorization boundary. Use `createIssue` or
   `createSubIssues`, or add an equivalent policy-enforced core operation before
   introducing a new write path.
3. Preserve the authenticated principal through API, MCP, duplication, batch,
   and integration flows. Do not elevate the caller or write task rows directly
   to bypass the service policy.
4. Add tests for an Admin success and a non-Admin denial at the service or route
   boundary, plus a UI test for the creation affordance.

For status changes, use `canSetIssueStatus` from the shared policy and keep a
server-side guard for direct, move, bulk, and workflow-driven transitions. Test
completed categories, not only a state whose displayed name is Done.

## Source of truth

The role map and shared status rule live in
[`packages/shared/src/policy/index.ts`](../packages/shared/src/policy/index.ts).
Issue mutations are enforced in
[`packages/core/src/work/issue-service.ts`](../packages/core/src/work/issue-service.ts)
and workflow changes in
[`packages/core/src/work/workflow-state-service.ts`](../packages/core/src/work/workflow-state-service.ts).
The UI reads the shared policy to hide or disable actions, while the core
services remain the enforcement point.
