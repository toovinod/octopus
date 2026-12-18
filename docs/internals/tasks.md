# Local task orchestration

This page describes the current daemon. [V2](../proposals/orchestration-v2.md) describes a proposed replacement for parts of it. When investigating a failure, identify the owning workspace, task, attempt, execution workspace and session before looking at a transcript. All five can matter after a retry.

Use `provider_capabilities` to discover eligible local targets. Discovery alone does not create a task. A delegated child records the exact provider instance, billing, selected model and effort, and the observed [credential generation](providers.md). If credentials change before session creation the daemon rejects the stale binding. A move to API billing on another adapter requires the exact instance ID. Spending grants remain separate work.

## What makes a child belong to a lead?

A parent link records lineage. Only children delegated by the current lead session belong to its tool-visible team. A handoff, a manual delegation and a provider's internal subagent are different operations. Never use a parent ID alone as authority to control a child.

| Entry                               | Where the target comes from                                                                                                                               | What happens                                                                                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create a team                       | [TaskPanel](../../apps/web/components/TaskPanel.tsx) sends a lead and a worker configuration through [TaskRpcs](../../packages/contracts/src/TaskRpcs.ts) | The daemon creates a queued task. The scheduler starts an attempt later.                                                                                                     |
| Delegate from chat                  | Trusted conversation or instructed coordinator                                                                                                            | Inherit the provider by default. Select a model, effort and role per child. Codex readers can share the current checkout. Independent writes use isolated committed sources. |
| User invokes the `delegate` control | A proposal decoded by [Orchestrator](../../apps/daemon/src/orchestration/Orchestrator.ts)                                                                 | The new task has a parent and its own isolation choice. It lacks the lead-session ownership stamp.                                                                           |
| User hands off a terminal task      | A target, instructions and optional context selections                                                                                                    | A new related task starts with the source role. There is no native session transfer.                                                                                         |

Follow [DaemonRpcHandlers](../../apps/daemon/src/rpc/DaemonRpcHandlers.ts) for client entry and [TaskTools](../../apps/daemon/src/agents/TaskTools.ts) for lead entry. The latter rejects unknown fields. `invoke` checks the current lead session and attempt, ownership and permissions. Revalidate those checks after changing delegation or retry. A stale tool registration must never acquire control of a new attempt.

Ordinary trusted chats obtain tools at provider startup. The daemon creates a supervision record on first delegation. Existing sessions with a provider-native tool catalog may need a fresh conversation. [Local routing](../proposals/v2/delegation-audit.md#local-routing-boundary) describes project settings, worker overrides and unsupported routes. Explicitly instructed coordinators receive delegation tools. A shared Codex reader stays in read-only mode. Its checkout is live and can change during analysis.

The default [turn lifecycle](../../apps/daemon/src/agents/makeAgentSession.ts) has no idle cutoff. A caller may provide an explicit watchdog policy. A wait RPC timeout ends only the wait.

## Trace a change through a reviewer

1. The first delegation creates a conversation root lazily. TaskStore records the child before the scheduler checks dependencies, cancellation and workspace ownership. No team setup or worker count is required.
2. Starting an attempt records its launch delivery. [TaskWorktrees.prepare](../../apps/daemon/src/orchestration/TaskWorktrees.ts) pins a start commit before creating the branch. Setup must finish before the session starts. The launch path selects Codex read-only or Claude plan mode for research and review, and ask mode for implementation. These are different provider policies. A role label alone proves no permission guarantee.
3. **A dependency orders work. A source determines the checkout.** `dependsOn` gates scheduling and contributes bounded result text. A reviewer that needs the implementation must name a completed child with `sourceTaskId`. Preparation uses its committed HEAD. Uncommitted edits can appear in a progress summary while remaining absent from the reviewer's files. Compare actual commit IDs before accepting the review.
4. A failed dependency leaves an ordinary dependent blocked. The scheduler fails a lead-delegated dependent when its dependency fails or is cancelled. A blocked task and a worker waiting for approval need different interventions.
5. Completion records the child outcome and a bounded parent note. An automatic result delivery requires a nonterminal parent whose current session matches the delegating session. A pending result read via `task_result` or `task_wait` can become observed before automatic delivery. Status and list calls do not consume it. Inspect delivery state before assuming a missing follow-up.
6. The lead evaluates the result. A completed task can still have uncommitted files. [Integration](boundaries.md) is explicit and checks the checkout again. A review of one commit does not cover later changes to that branch.

## Durable state and restart

[TaskStore.commit](../../apps/daemon/src/orchestration/TaskStore.ts) groups state, journal entries and applicable attempt, delivery and receipt writes in SQLite. Its change notification wakes readers after commit. The journal includes task state used by recovery. Do not prune it on the assumption that every projection is independently authoritative. Git and provider calls happen outside that transaction.

| Observation                             | Interpretation and next check                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same request, response lost             | Reuse the original request ID and payload within its original scope. A changed fingerprint is rejected. The RPC ID is optional. A second click generating a new ID is a new request.                          |
| Receipt reserved without a response     | The outcome is uncertain. Inspect the task and actual Git state before another mutation. External controls can reserve and respond in separate transactions.                                                  |
| Starting with pending launch on restart | Startup can resume that attempt. Check the pinned checkout and pending record.                                                                                                                                |
| Dispatching without confirmation        | Reconciliation can mark it interrupted. A crash between provider acceptance and local acknowledgement cannot establish whether work ran. Do not resend blindly.                                               |
| Cancelled but still busy                | Cancellation records state before asynchronous session shutdown finishes. The scheduler tracks stopping sessions. Check process exit and workspace ownership separately.                                      |
| Retry                                   | Failure, cancellation or interruption can return the task to the queue. It clears the session and preserves the execution workspace when present. The next start increments the attempt. Inspect prior edits. |
| Follow-up to completed work             | A lead's task_message can reuse an idle worker session subject to session and workspace checks. A user's message control on a terminal task creates a related task.                                           |

## Handoff and inspection

The handoff control requires a terminal source. Omitting the objective requires explicit instructions when selective context is used. The files option supplies a summary. Choosing a new checkout separately controls which Git state arrives. Copying a separate source worktree requires completed, non-checkpoint work. Context is sliced as text at multiple boundaries. It has no model-aware guarantee that a constraint survives.

Use `taskDiagnostics` to inspect attempts and grouped dispatch counts. Use `taskOrigin` to relate a historical session to its attempt. [TeamActivity](../../apps/web/components/TeamActivity.tsx) combines a workspace task feed with a short live preview. A fresh subscription or a large journal gap can replace the task list with a snapshot. The recent activity list is bounded. Inspect session history for the actual output.

See [verification](testing.md) for how to distinguish recovery evidence, a real worktree and a provider result.
