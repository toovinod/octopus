# M05 safe workspaces build plan

Spec: [M05 design](../specs/2027-01-01-m05-safe-workspaces-design.md).

## Rules for every part

- Real Git, SQLite, services and temporary folders. No mocks of the store, orchestrator or Git. ReplayAdapter stands in for a provider, as in the existing suites.
- Write the failing test first, then the code. Run only the suites next to the change while building.
- The full gates run once per milestone. Do not rerun a passing suite without a change that could affect it.
- No visible UI change without an approved mockup.
- Migrations only through `bun run --cwd apps/daemon db:generate`, then register the folder in `embeddedMigrations.ts`.
- Conventional commits, no co-author lines, no em dashes.

## Order

Parts 1 and 3 run in parallel in separate worktrees. They share no service except small additions to contracts.
Part 2 follows part 1, because both change `Orchestrator.ts` and `TaskWorktrees.ts`.
Part 4 follows all of them.

## Part 1: snapshots and the left-out notice

Files: new `checkpoints/workspaceSnapshot.ts` and its test, `orchestration/TaskWorktrees.ts`, `orchestration/Orchestrator.ts`, `agents/TaskTools.ts`, `contracts/src/TaskRpcs.ts`.

- `captureSnapshot(worktree, ref, include)` returns `{ commit, omitted: { untracked, untrackedCount, submodules } }`, with at most 40 untracked paths.
  Temporary copy of the index, `git add --update`, then the literal `include` paths, `write-tree`, and a commit whose parent is HEAD.
  Capture the tree twice. If they differ, try once more, then fail with a clear message.
  If the ref exists, return its commit unchanged.
- Refuse in `include`: ignored files, paths that leave the workspace (also through a symlinked parent), directories, nested repositories and missing files.
- Ref: `refs/octopus/checkpoints/<workspaceId>/snapshots/<hash of the scoped request ID>`, so `deleteCheckpoints` already removes it with the workspace.
- `delegate_task` accepts `isolation: "snapshot"` and `include`. Only roles `research` and `review`, never with `sourceTaskId`. `include` without a snapshot is refused.
- Capture from the lead's execution workspace at delegation time, after authorization. Do not hold the orchestrator's global lock while Git reads files. Recheck authorization and the receipt before creating the task.
- The task keeps `snapshot: { commit }`. `prepare` starts from that commit on a `checkpoint-` branch, which existing rules already refuse to integrate or build on.
- Replies for snapshot and isolated children include `notIncluded` when something was left out. An isolated child of a dirty checkout gets the changed file count and paths.

Done when tests show: staged, unstaged, deleted, included and excluded files land correctly; the original files, index and HEAD are byte-identical; an edit after delegation is not seen by a queued child; a repeated request makes one ref and one child; an implementer request is refused.

## Part 2: review coverage and plan-bound integration

Files: `orchestration/TaskWorktrees.ts`, `orchestration/Orchestrator.ts`, `contracts/src/TaskRpcs.ts`, the call in `TaskPanel.tsx` without visual change.

- Record `startCommit` on the task when its checkout is ready.
- Coverage is `current`, `stale` or `live`, computed when read and never stored.
- `controlTask` takes optional `expected: { source, target }` and `acceptStaleReview`.
- The "Integrate anyway" button and stale label wait for design approval. The refusal ships with them.

Done when tests show: H reviewed then H2 added gives stale and a refusal; a new review clears it; a branch moved after planning is refused with refs, index and files unchanged; unreviewed work still integrates.

## Part 3: folder projects, daemon side

Files: `contracts/src/Project.ts`, `contracts/src/ProjectRpcs.ts`, `database/schema.ts` and a generated migration, `projects/ProjectService.ts`, `workspaces/WorkspaceService.ts`, `workspaces/forkBranch.ts`, `files/FileService.ts`, `git/GitService.ts`, `sessions/SessionService.ts`.

- `project.kind` is `git` by default or `folder`. `addProject` takes an optional `withoutGit`. Nothing in the UI sends it yet.
- A folder inside an existing repository still becomes a Git project.
- Folder workspaces are in place, with empty `branch` and `baseBranch`.
- One typed `RequiresGitError` for worktrees, diff, commit, pull requests and revert. Saving a checkpoint is skipped quietly, without a warning per message.
- File listing and search walk the folder: skip `.git` and `node_modules`, do not follow symlinks, stop at 20,000 files and report that the list was cut.
- `addProject` with `initialize` on an existing folder project turns that same project into a Git project and keeps its chats.

Done when tests show: open, list, search, read and chat work with no `.git` created; each Git action returns `RequiresGitError`; a populated older database upgrades with every project as `git`; initialize keeps the sessions.

Delegation in a folder project belongs to part 4, after part 1 is merged: shared Codex readers work, other children get the `RequiresGit` message.

## Part 4: integration, faults, live checks and review

1. Merge the parts and finish folder delegation.
2. Interrupted work: stop after the task ref is created, during setup and during the final merge.
3. Live, once each: Claude lead with a Codex snapshot review, the reverse, Codex write denial (direct edit, shell, symlink), and both CLIs in a folder without Git.
4. Full gates once.
5. Independent review for bugs and performance. Check every finding, fix and test the valid ones, then one check of the fixes.
6. Update `docs/internals` and the M05 status in `delivery.md`.
