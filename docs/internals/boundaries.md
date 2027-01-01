# Workspace and trust boundaries

Paths in the first four sections start in `apps/daemon/src`. Use a disposable repository with known tracked, untracked and dirty files. Keep real user repositories out of destructive scenarios.

## Files and project trust

Follow `rpc/FileRpcHandlers.ts` to `files/FileService.ts`, leavesRoot and readWorkspaceFile. Treat a UI path as input. Resolve it relative to the selected workspace and check real containment, including symlinks. A legitimate workspace can itself live under a symlink. Respect project trust when loading provider configuration and setup scripts. Opening a repository must not silently grant command execution.

## Folder projects

The daemon accepts `addProject({ path, withoutGit: true })`. A path inside a repository opens its Git root. Otherwise the project stays in place with empty branch fields. `withoutGit` takes precedence if both flags are set. Calling `addProject({ path, initialize: true })` later updates the project and its workspaces in one database transaction, preserving session IDs and history.

Use the stored project kind to decide whether Git is available. Folder sessions skip checkpoint capture. Fork detection starts only if a repository appears in the folder. Revert, Git actions and worktree creation return `RequiresGitError`. Delegation there allows only shared Codex readers, and every other child is refused with the same message. Archiving stops processes and leaves the folder in place. The terminal and run script use that same folder.

Browsing a folder project reads one directory at a time. Search uses a short-lived index of up to 20,000 files, nearest folders first, and `getFileIndexStatus` reports whether more were left out. Both skip symlinks, `.git` and `node_modules`. Search also skips folders it cannot read.

## Worktrees, Git and pull requests

Trace `workspaces/WorkspaceService.ts`, WorkspaceLock, createWorktree and removeWorktree. Distinguish an in-place workspace from a task-owned checkout. Never infer ownership from a branch name. Verify the base commit and destination before applying a child diff. [TaskWorktrees](../../apps/daemon/src/orchestration/TaskWorktrees.ts) checks ownership refs and branch identity. Integration requires a completed task, idle workspaces and clean source and target. Checkpoint branches are for comparison. Sibling path overlap is a warning, not a Git merge result. Conflict resolution creates separate work for review. Archive requires an integrated source tip and retains the branch. Never force cleanup to bypass any of these checks. The one exception runs at startup: a worktree that Git was still creating when it was killed has no index and stays locked, so nothing ever ran in it and it is removed.

`git/GitService.ts` owns repository actions. Follow runGit, runGh and pollPullRequestChecks into PullRequestPanel. Exercise an unavailable CLI, a stale head and pending checks. A successful local commit says nothing about remote publication. Do not push, merge or close a PR to prove local UI behavior.

## Checkpoints

The [session service](../../apps/daemon/src/sessions/SessionService.ts) tries to capture a Git tree before a message reaches its turn. Queued work gets its checkpoint when the turn starts. A failed capture can leave a valid conversation without a checkpoint. [Checkpoint storage](../../apps/daemon/src/checkpoints/workspaceCheckpoints.ts) uses a temporary index and hidden refs shared across worktrees.

**Revert changes workspace files and leaves chat history intact.** Other chats in the same checkout can lose later edits too. [RevertDialog](../../apps/web/components/RevertDialog.tsx) previews that consequence. The service blocks running or approval-waiting agents, records a before-revert tree, restores files and can change staging. A preview is not a lock. Recheck the actual affected paths and ask before destructive action. A recovery ref is no guarantee of full recovery after a failed filesystem operation.

Verify only in a disposable checkout. Include changes from two sessions, staged files, new files and an ignored file. Compare worktree, index, HEAD and transcript independently. Never infer provider rollback from a successful file restore.

## Processes and terminal

Follow TerminalRpcHandlers → `terminals/TerminalService.ts` → spawnTerminal and Scrollback. For interactive failures use an actual PTY. Verify resize, input, reconnect, exit and cancellation. Check that repeated tab changes do not start another shell. For workspace scripts inspect runSetupScript, runRunScript, CappedOutput and the process registry. Differentiate a detached view from a terminated job.

## Desktop and accounts

For shell lifecycle inspect `apps/desktop/src-tauri/src/lib.rs`, updates.rs and the web daemonRuntime. Test a sidecar exit and visible recovery in the packaged shell when changing IPC. Keep signing credentials out of logs and do not trigger a release as a smoke test.

`apps/api/src/createApp.ts` mounts auth routes. Follow `packages/auth/src/createAuth.ts`, membershipHooks, `packages/db-cloud/src/schema.ts` and `packages/email/src/EmailService.ts` for membership and invitations. Verify cross-organization denial using isolated accounts and a local delivery sink. Do not send real invitations. Cloud schema migration instructions are in [Contributing](../../CONTRIBUTING.md). An account session alone conveys no authority over another machine's workspace.
