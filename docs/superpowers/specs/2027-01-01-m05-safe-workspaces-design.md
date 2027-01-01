# M05 revision-safe workspaces

**Status: approved 2027-01-01, including the three decisions at the end.**

Milestone M05 from [delivery](../../proposals/v2/delivery.md#m05--revision-safe-workspaces), scenarios V06, A08 to A11 and A23 from [verification](../../proposals/v2/verification.md).

## Intent

An agent works on the files the user thinks it is working on.
A review says exactly which version it covers, and stops counting when that version changes.
A folder without Git can be opened and inspected without Octopus creating a repository.

## Current behavior (verified in code on 76dcf3f)

- An isolated child starts from the workspace's committed HEAD (`TaskWorktrees.prepare`).
  Uncommitted edits are left behind, and `delegate_task` returns only a task ID, so neither the lead nor the user is told.
- Only Codex readers can see uncommitted edits, by sharing the live checkout.
  Claude readers always get a worktree at HEAD.
- `prepare` already pins each task's start commit in `refs/octopus/tasks/<branch>`, but no task or review reports it.
- `integrate` refuses dirty checkouts and conflicts, and rechecks HEAD during its own run.
  It does not know whether the work was reviewed, or whether either branch moved after the user looked at the plan.
- Adding a folder without Git offers only to initialize Git (`ProjectService.add`, `NewProjectDialog`).
- Checkpoints capture files with `git add --all` (`snapshotTree`).
  In a throwaway repository this included an unignored `.env`, and failed when the folder held a nested repository with no commits.

## Approaches for snapshots

- **A. A hidden commit built from a temporary index (chosen).**
  Uses the same technique as checkpoints, and the existing worktree path can start from it.
- **B. Ask the user or lead to commit first.**
  No code, but it changes the user's branch history to get a review.
- **C. Copy the folder.**
  Loses history and diffs, and copies ignored files and secrets.

## Design

### 1. Snapshots of uncommitted work

1. `delegate_task` accepts `isolation: "snapshot"` and an optional `include` list of untracked paths.
2. The snapshot contains every change to tracked files, staged or not, plus the untracked files named in `include`.
   Ignored files, paths outside the workspace and nested repositories are refused in `include`.
3. It is captured when the lead delegates, not when the child starts.
   A queued reviewer then sees what the lead meant, even if editing continues.
4. Capture copies the real index, runs `git add --update` plus the named paths, and writes a commit whose parent is HEAD.
   It captures twice and compares the trees.
   If files keep changing it fails with a message instead of saving a mixed state.
   The user's files, index, branch and HEAD are not touched.
5. The commit is kept at a hidden ref keyed by the request ID, so a retried request reuses it.
   It is removed together with the workspace's checkpoints.
6. The reply lists what was left out: untracked files (first 40 and a count) and submodules with uncommitted changes.
7. An isolated child started without a snapshot from a dirty checkout gets the same notice: "3 uncommitted files are not included."
8. Snapshots are for `research` and `review` only.
   An implementer built on a snapshot would carry the user's unfinished edits into its branch, and integrating it would then commit them.
   That request is refused with the reason.

### 2. Reviews tied to a version

1. Each task attempt records `startCommit`, the commit its checkout began from, and returns it in `task_status` and `task_result`.
2. A review of a `sourceTaskId` covers that commit.
   It is `current` while the source branch is still there and the source checkout is clean, and `stale` otherwise.
3. A snapshot review covers the snapshot.
   It is `stale` when capturing the same paths again gives a different tree.
4. A reader sharing the live checkout is labelled `live` and never counts as a review of a fixed version.
5. Octopus reports coverage only.
   It does not guess from the review's text whether the reviewer approved.

### 3. Integration applies what the user saw

1. The plan returns the source and target commits it was computed from.
2. `integrate` accepts those two commits and refuses if either branch has moved: "The branch changed since you checked. Check again."
3. If the source has reviews and none is current, `integrate` refuses and names both commits.
   An explicit `acceptStaleReview` lets the user continue.
   Work that was never reviewed can still be integrated, as today.
4. When integration needs a merge commit, the plan says that the combined result has not been reviewed or tested.

### 4. Folders without Git

1. `project` gets a `kind` of `git` (default, including all existing rows) or `folder`.
   Opening a folder never runs `git init`.
2. These work: chat, terminal, run script, file browsing and search, and shared read-only Codex children.
   File listing walks the folder, skips `.git` and `node_modules`, does not follow symlinks and stops at 20,000 files with a visible notice.
3. These return one typed `RequiresGit` error: worktrees, isolated and snapshot children, diff, commit, pull requests, checkpoints and revert.
   A Claude reader is included, because Claude's plan mode is not proof that it cannot write.
4. The user can turn the folder into a Git project later, through the existing initialize action.

### 5. What read-only really means

Codex read-only mode asks the Codex sandbox to block writes.
M05 tests that live with a direct edit, a shell write and a write through a symlink, and records the result with the CLI version.
Claude readers keep getting their own checkout.
No new sandbox is built here.

## Interface changes that need design approval first

All three mockups were approved on 2027-01-01.

- Add project: an "Open without Git" choice beside the current initialize offer.
- Folder projects: Diff and Pull request leave the tool list, and one line explains why beside an "Initialize Git" button.
- Task panel: "Reviewed <commit>" or "Review outdated" beside the status. The refusal names both commits and offers "Review again", "Integrate anyway" and "Dismiss".

The refusal in 3.3 ships together with its button, so the user is never stuck without a way forward.

## Build order

Each slice is a separate commit series and can be reviewed alone.

1. Snapshots and the left-out notice.
2. Review coverage and plan-bound integration.
3. Folder projects.
4. Fault tests, live checks and docs.

## Not in M05

- Testing and reviewing the merged result in a temporary checkout. It needs project scripts (M12) and review dispatch (M07).
  The M05 checklist in `delivery.md` includes this "verify candidate" step, so that part stays open and will be marked so.
- Rolling back the provider's conversation along with files.
- Copying workspaces between machines (M09).
- Writable children in folders without Git.
- Changing how checkpoints treat untracked files or nested repositories. Flagged above as a separate fix.

## Verification

Real Git, SQLite and orchestrator services in temporary folders, extending the existing suites.

- **Snapshot:** staged, unstaged, deleted, included and excluded files. The child sees the right set, and the original index, files and HEAD are byte-identical.
- **Queued snapshot:** the user edits after delegating. The reviewer still sees the captured version.
- **Retry:** the same request ID twice, and a stop between capture and task creation. One snapshot, one child.
- **Stale review:** review commit H, add H2. The review turns stale, integration refuses, and a new review clears it.
- **Moved branch:** either branch moves between plan and integrate. Refused, with no change to refs, index or files.
- **Interrupted work:** stop the daemon after the task ref is created, during setup, and during the final merge. Retry reaches a correct state or reports what to inspect.
- **Conflict:** two children edit the same lines. The second is held and the original is unchanged.
- **Folder project:** open, chat, browse and delegate a Codex reader. No `.git` appears, and a worktree request returns `RequiresGit`.
- **Upgrade:** open a populated earlier database. Every project keeps its data and becomes `git`.
- **Live:** a Claude lead with a Codex snapshot review, the reverse, the Codex write-denial test, and both CLIs in a folder without Git.

## Decisions (confirmed 2027-01-01)

1. A stale review blocks integration until the user confirms.
2. Untracked files are left out of a snapshot unless named.
3. Snapshots are for research and review only.
