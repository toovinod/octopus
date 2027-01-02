# Local task orchestration

This page describes the current daemon. [V2](../proposals/orchestration-v2.md) describes a proposed replacement for parts of it. When investigating a failure, identify the owning workspace, task, attempt, execution workspace and session before looking at a transcript. All five can matter after a retry.

Use `provider_capabilities` to discover eligible local targets. Discovery alone does not create a task. A delegated child records the exact provider instance, billing, selected model and effort, and the observed [credential generation](providers.md). If credentials change before session creation the daemon rejects the stale binding. A move to API billing on another adapter requires the exact instance ID. Spending grants remain separate work.

## What makes a child belong to a lead?

A parent link records lineage. Only children delegated by the current lead session belong to its tool-visible team. A handoff, a manual delegation and a provider's internal subagent are different operations. Never use a parent ID alone as authority to control a child.

| Entry                               | Where the target comes from                                                                                                                               | What happens                                                                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create a team                       | [TaskPanel](../../apps/web/components/TaskPanel.tsx) sends a lead and a worker configuration through [TaskRpcs](../../packages/contracts/src/TaskRpcs.ts) | The daemon creates a queued task. The scheduler starts an attempt later.                                                                                                                                                   |
| Delegate from chat                  | Trusted conversation or instructed coordinator                                                                                                            | Inherit the provider by default. Select a model, effort and role per child. Codex readers can share the current checkout. Research and review can use a snapshot of it. Independent writes use isolated committed sources. |
| User invokes the `delegate` control | A proposal decoded by [Orchestrator](../../apps/daemon/src/orchestration/Orchestrator.ts)                                                                 | The new task has a parent and its own isolation choice. It lacks the lead-session ownership stamp.                                                                                                                         |
| User hands off a task               | A target, instructions and optional context selections                                                                                                    | A new related task starts with the source role. There is no native session transfer.                                                                                                                                       |

Follow [DaemonRpcHandlers](../../apps/daemon/src/rpc/DaemonRpcHandlers.ts) for client entry and [TaskTools](../../apps/daemon/src/agents/TaskTools.ts) for lead entry. The latter rejects unknown fields. `invoke` checks the current lead session and attempt, ownership and permissions. Revalidate those checks after changing delegation or retry. A stale tool registration must never acquire control of a new attempt.

Ordinary trusted chats obtain tools at provider startup. The daemon creates a supervision record on first delegation. Existing sessions with a provider-native tool catalog may need a fresh conversation. [Local routing](../proposals/v2/delegation-audit.md#local-routing-boundary) describes project settings, worker overrides and unsupported routes. Explicitly instructed coordinators receive delegation tools. A shared Codex reader stays in read-only mode. Its checkout is live and can change during analysis.

A lead's `task_cancel` stops the whole delegated subtree, including queued and starting helpers. An active user-created task anywhere below the target blocks the entire stop. The error identifies it by ID and a short prompt. The user's Cancel still reaches every descendant. Work that a user-created task delegated counts as the user's, also after that task ended. The stop is one commit, so a daemon that ends during it leaves every task running or every task cancelled. Supply a `requestId` to repeat a stop safely, also after the helper started a new attempt. Receipts belong to the lead's session, so a lead that is itself retried starts with none.

`task_retry` requires a `taskId` and a fresh `requestId`. Optional `text` gives instructions for the new attempt. The reply lists the lead's helpers that failed solely because of this task in `failedDependents`. Retry those separately. Reusing the same request and payload returns the original reply.

A lead in plan or read-only mode cannot retry, message or redirect an implementation helper, because that would authorize edits. It can still stop one.

### Snapshots of uncommitted work

`delegate_task` with `isolation: "snapshot"` gives a `research` or `review` child its own checkout of the lead's uncommitted work.
[captureSnapshot](../../apps/daemon/src/checkpoints/workspaceSnapshot.ts) saves every change to tracked files, staged or not, plus the untracked files named in `include`.
It works on a temporary index and writes a hidden commit on top of HEAD, so the lead's files, index and branch stay as they are.
It refuses ignored files, folders, nested repositories, and paths outside the workspace or behind a symbolic link.
If files keep changing while Git reads them, the request fails and nothing is saved.

- The snapshot is taken from the lead's execution workspace when it delegates. A queued child does not see later edits.
- Git reads the files without the orchestrator lock. `invoke` repeats the authorization, ownership and receipt checks before it creates the child.
- The ref is `refs/octopus/checkpoints/<workspaceId>/snapshots/<key>`, where the key covers the lead session, request ID and payload. A repeated request reuses it, also after a stop between capture and task creation. Archiving the workspace removes it with the checkpoints.
- The task records `snapshot.commit`. Its branch starts with `checkpoint-`, which integration and source selection refuse.
- Implementers are refused, because integrating their branch would commit the user's unfinished edits. A snapshot cannot be combined with `sourceTaskId`.

The reply and the task carry `notIncluded` when something was left out.
For a snapshot it holds the untracked paths (first 40 and a count) and the submodules with uncommitted changes.
For any other isolated child it holds the changed paths (first 40 and a count) of the checkout the child starts from, which is the source task's checkout when `sourceTaskId` is set.
It describes the moment of delegation. If Git cannot list those changes, the child is still created and the daemon logs a warning.

The default [turn lifecycle](../../apps/daemon/src/agents/makeAgentSession.ts) has no idle cutoff. A caller may provide an explicit watchdog policy. A wait RPC timeout ends only the wait.

### Redirect a working helper

`task_redirect` and the `redirect` control send a message into a helper's running turn. `task_message` still waits for the turn to end.
A redirect is accepted only while the task is `starting`, `running` or `awaitingApproval`.

- The message is saved as a `redirect` delivery before anything is sent, and the request's receipt holds that delivery's ID. A repeated request reports the same delivery and never sends twice.
- `steer` in the Orchestrator sends it through `SessionService.steerMessage`, which never queues in the session, so a message that still waits is always in SQLite. The orchestrator lock is held only to claim and to settle the delivery.
- `steered` means the agent took it during the turn. `queued` means it still waits: the turn is starting, waits on the user or has ended. Reconciliation tries again while the turn runs, and otherwise gives the message its own turn before the task can complete. A message the agent refuses is not offered again during that turn.
- `sent` means it got its own turn. `notSent` means the task ended before the agent took it.
- `uncertain` means the send failed without an answer, or the daemon stopped during it. It is never sent again by itself. The user settles it with `resolveDelivery`. If the task completes meanwhile, its result says that the redirect may not have arrived.
- A redirect never answers an approval, a plan or a question, and never replaces one.

### When a plan limit ends a turn

The chat owns `limitPause`. Reconciliation reads it before deciding whether a failed turn ended the task, including on restart. A waiting or uncertain pause keeps the same attempt, session, files and checkout reservation. Dependents wait. When the chat runs again, the task follows it. Only the chat sends the continuation.

- Each transition to `paused` records one result delivery to the lead in the same transaction. It gives the reset time when known. A paused lead keeps incoming results pending. An idle lead with unfinished helpers stays open.
- `task_list`, `task_status` and `task_wait` report `resetsAt`, `continueAtReset` and `uncertain` for a paused child. The wait returns immediately. Message stays pending until the chat continues and becomes idle. Redirect needs a working turn. Cancel and handoff clear the pause.
- For queued work the scheduler checks the provider instance, credential generation and model. Claude's weekly Opus and Sonnet windows hold only their own model. A rejected window with a future reset sets `limitResetsAt` and gives `waitingFor` the kind `limit`. The scheduler wakes on changes or the earliest reset, and looks again every minute while a task waits for one. [UsageLimits](../../apps/daemon/src/sessions/UsageLimits.ts) saves windows that refuse work, so the wait survives a restart.

The task panel and the lists read the pause from the task's chat in the client store, which `watchSessions` keeps current. It is never copied onto the task.

Replay covers task recovery and manual continuation. A live provider reset remains unverified.

### When a helper goes silent

After 10 minutes without anything from the agent during a running turn, its session carries `quiet: { since, command }`.
`command` says that a command is still running. Waiting for an approval, an answer or a plan decision never counts.

- The 30 second sweep in [SessionService](../../apps/daemon/src/sessions/SessionService.ts) sets it, and the next recorded event clears it. Output that Octopus does not record, such as a subagent's, clears it at the next sweep.
- Each change is published once and nothing is stored. A new `watchSessions` subscriber gets it with the snapshot.
- `task_list`, `task_status` and `task_wait` report `silentMinutes` and `runningCommand`. Nothing is stopped, because silence does not prove that the agent is stuck.

### What a review covers

A review covers one commit, recorded as `startCommit` when the reviewer's checkout is ready.
Once the review completes, `reviewed` stays set, so a follow-up or a retry cannot hide it.

- `task_status`, `task_result` and `task_wait` add `coverage` for a completed review. It is computed when read and never stored.
- `current` means the source branch is still at that commit and clean. For a snapshot review it means capturing the same paths again gives the same files.
- `stale` means the work changed or could not be read. `live` means a shared reader saw files that other work could change.
- A branch made to resolve conflicts, or to continue reviewed work, carries the source's reviews, which its new commits make stale.
- `controlTask` with `integrate` refuses work whose reviews are all stale unless `acceptStaleReview` is sent with the `expected` commits. It refuses when either branch moved from `expected`. Work nobody reviewed integrates without a review.
- `controlTask` with `review` repeats the newest review at the branch's current commit.
- A project's setup script runs in the reviewer's checkout too. Coverage does not notice tracked files that setup changed there.

## Trace a change through a reviewer

1. The first delegation creates a conversation root lazily. TaskStore records the child before the scheduler checks dependencies, cancellation and workspace ownership. No team setup or worker count is required.
2. Starting an attempt records its launch delivery. [TaskWorktrees.prepare](../../apps/daemon/src/orchestration/TaskWorktrees.ts) pins a start commit before creating the branch. Setup must finish before the session starts. The launch path selects Codex read-only or Claude plan mode for research and review, and ask mode for implementation. These are different provider policies. A role label alone proves no permission guarantee.
3. **A dependency orders work. A source determines the checkout.** `dependsOn` gates scheduling and contributes bounded result text. A reviewer that needs the implementation must name a completed child with `sourceTaskId`. Preparation uses its committed HEAD. Uncommitted edits can appear in a progress summary while remaining absent from the reviewer's files. Compare actual commit IDs before accepting the review. `waitingFor` in TaskRpcs computes why a queued task has not started, when it is read.
4. A failed dependency leaves an ordinary dependent blocked. The scheduler fails a lead-delegated dependent when its dependency fails or is cancelled. A blocked task and a worker waiting for approval need different interventions.
5. Completion records one result row per child attempt and completion, keyed by `completionId`, so a repeated completion inserts nothing. A result for a lead that cannot receive it now (stopped, switched session or terminal) is `retained` and stays readable through `task_result`. Results pending while the lead is busy are claimed together as one `dispatching` generation of at most 16 KB and sent as one follow-up naming `(delivery <generation>)`. A read through `task_result` or `task_wait` of a finished child marks the rows it returns `observed`. Answers from before a follow-up come back as `earlierResults`, up to 16 KB, and `unreadResults` counts those left for another read. An unfinished child's earlier results stay for automatic delivery, and a claim only moves rows that are still pending, so the same result is never both read and woken. Status and list calls do not consume it. `task_wait` follows store changes rather than polling and returns `needsInput` for a child awaiting approval. `task_status` reports `uncertainDeliveries` for a child whose wake may not have arrived. Inspect the lead's inbox (`taskInbox`) before assuming a missing follow-up.
6. The lead evaluates the result. A completed task can still have uncommitted files. [Integration](boundaries.md) is explicit and checks the checkout again. A review of one commit does not cover later changes to that branch.

## Durable state and restart

[TaskStore.commit](../../apps/daemon/src/orchestration/TaskStore.ts) groups state, journal entries and applicable attempt, delivery and receipt writes in SQLite. Its change notification wakes readers after commit. The journal includes task state used by recovery. Do not prune it on the assumption that every projection is independently authoritative. Git and provider calls happen outside that transaction.

| Observation                             | Interpretation and next check                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same request, response lost             | Reuse the original request ID and payload within its original scope. A changed fingerprint is rejected. The RPC ID is optional. A second click generating a new ID is a new request.                                                                                                                                                                                                                      |
| Receipt reserved without a response     | The outcome is uncertain. Inspect the task and actual Git state before another mutation. External controls can reserve and respond in separate transactions.                                                                                                                                                                                                                                              |
| Starting with pending launch on restart | Startup can resume that attempt. Check the pinned checkout and pending record.                                                                                                                                                                                                                                                                                                                            |
| Dispatching without confirmation        | Reconciliation can mark it interrupted. A crash between provider acceptance and local acknowledgement cannot establish whether work ran. Do not resend blindly.                                                                                                                                                                                                                                           |
| Claimed wake on restart                 | Reconciliation looks for `(delivery <generation>)` in the lead's recent history. Found means `sent`. Otherwise the rows become `uncertain` and are never resent automatically. If the task has nothing else to do it is `interrupted`, so its earlier answer is not reported as the final one. The user resends or dismisses each with `resolveDelivery`. A stopped or retried lead accepts only dismiss. |
| Wake marked sent on restart             | A send returns before the chat stores the message. If the chat never stored it, reconciliation treats the wake like a claimed one without a message: it becomes `uncertain` and is never resent automatically.                                                                                                                                                                                            |
| Cancelled but still busy                | Cancellation records state before asynchronous session shutdown finishes. The scheduler tracks stopping sessions. Check process exit and workspace ownership separately.                                                                                                                                                                                                                                  |
| Retry                                   | The user can retry failed, interrupted or cancelled tasks. A lead can retry its own failed or interrupted helpers and those it cancelled itself. Missing cancellation records count as user stops. The next attempt waits for session shutdown and keeps the provider, account, model, effort, checkout and files.                                                                                        |
| Follow-up to completed work             | A lead's task_message can reuse an idle worker session subject to session and workspace checks. A user's message control on a terminal task creates a related task.                                                                                                                                                                                                                                       |

## Refusals

Every refused command is a `TaskError` with a `code` from [TaskRpcs](../../packages/contracts/src/TaskRpcs.ts), a sentence for the reader and `retryable`.
Branch on the code and never on the sentence.
A tool reply carries the same three as `error`, `code` and `retryable`.

- `retryable` is true for `busy` and `unavailable`. The same command, sent as a new request, can succeed later without any other change.
- `uncertain` means an earlier try may have taken effect. Inspect the task before sending anything again.
- `internal` means that Octopus failed. Only the log has the cause.
- A repeated request ID of a refused archive, integrate, conflicts or resolve returns the stored refusal with its code. A refusal stored before codes existed reads as `internal`.
- The Orchestrator logs each refusal once with its code and its cause. The cause never leaves the daemon.

## Handoff and inspection

The handoff control accepts a paused or terminal source. For a paused source the cancellation and the new task are committed together, and the old session is stopped. Omitting the objective requires explicit instructions when selective context is used. The files option supplies a summary. Choosing a new checkout separately controls which Git state arrives. Copying a separate source worktree requires completed, non-checkpoint work. Context is sliced as text at multiple boundaries. It has no model-aware guarantee that a constraint survives.

Use `taskDiagnostics` to inspect attempts and grouped dispatch counts. Use `taskOrigin` to relate a historical session to its attempt. [TeamActivity](../../apps/web/components/TeamActivity.tsx) combines a workspace task feed with a short live preview. A fresh subscription or a large journal gap can replace the task list with a snapshot. The recent activity list is bounded. Inspect session history for the actual output.

See [verification](testing.md) for how to distinguish recovery evidence, a real worktree and a provider result.
