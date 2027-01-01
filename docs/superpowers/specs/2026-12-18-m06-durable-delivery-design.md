# M06 durable result delivery

Milestone M06 from [delivery](../../proposals/v2/delivery.md#m06--durable-delivery-core), scenarios V10 and V12 from [verification](../../proposals/v2/verification.md).

## Intent

A child's result reaches its lead once, without polling, whether the lead is busy, idle, stopped, switched or restarted.
If Octopus cannot tell whether a wake reached the provider, it says so instead of sending another paid turn or failing the lead.

## Current behavior (verified in Orchestrator.ts and TaskStore.ts)

- `finish` inserts a `taskEffect` row of kind `result` only when the parent is not terminal and the child was delegated by the parent's current session.
  Otherwise the result is only appended to the parent's notes and nothing can deliver it later.
- `reconcile` sends up to five pending rows as one follow-up when the lead session is idle: `pending → dispatching → sent`.
- `task_result` and `task_wait` mark rows `observed`.
  `task_wait` loops every 250 ms for up to 30 s and takes the global orchestration lock on each iteration.
- On restart a `dispatching` row fails the whole lead with "Unconfirmed dispatch".
- A child waiting for approval is invisible to a waiting lead until it finishes.

## Approaches

- **A. Evolve `taskEffect` into the inbox (chosen).**
  Add result identity, wake generation and the missing states to the existing table, in the existing `TaskStore.commit` transaction.
  One migration, no second store, smallest diff.
- **B. New Inbox and Wake tables on DecisionStore.**
  Closer to the long-term command path, but task state would live in two stores until M07 and every delivery write would cross them.
- **C. Port the t3code cohort model.**
  Proven in production, but it combines cohort disposition, generation, wake policy and delivery state, and most of its comments describe races between them.

## Design

1. **Result identity.**
   Each completion gets `completionId = <childId>:<attempt>:<n>`, where `n` counts completions in that attempt, because a follow-up to the same worker can complete again.
   A unique index on `(taskId, completionId)` makes a repeated `finish` a no-op.
2. **States.**
   `pending → claimed(generation) → delivered | observed`, plus `retained` and `uncertain`.
   `retained` replaces today's silent drop when the lead is stopped, cancelled or no longer owns the child.
   Retained results stay readable through `task_result` and are never sent automatically.
3. **Wake.**
   When the lead is idle, one transaction claims every pending row for it under the next generation, up to 16 KB of result text.
   Overflow stays pending for the next generation.
   A busy lead keeps rows pending and receives them after its current turn, as today.
   Results that arrive after a claim join the next generation.
4. **Waits without polling.**
   `task_wait` rereads the child after each `TaskStore` change notification and never holds the orchestration lock while waiting.
   It returns early when the child completes, fails or needs input.
   A timeout returns the current status and leaves the result pending for automatic delivery.
   Reading a terminal child claims and observes its pending rows in the same transaction, so a wake cannot also send them.
5. **Restart.**
   The wake message carries its generation ID.
   If the lead's history contains that user message, the claim becomes `delivered`.
   Otherwise the claim becomes `uncertain`: shown in `task_status` and `taskInbox`, never resent automatically, and the lead is no longer failed for it while it has other work. With nothing else to do it is interrupted, so a turn from before the result does not pass as its answer.
   Verified in makeAgentSession: the user message is emitted just before the provider call but persisted asynchronously, so its absence after a crash cannot prove the provider never received it.
6. **Provider switch.**
   Verified in SessionService: switching an ordinary chat's provider keeps the Octopus session ID, and task sessions reject in-place switches.
   Delivery already follows the lead session, so this needs no change in M06.
   States reuse the existing names where they match: `dispatching` is the claim and `sent` is delivered.
7. **Questions.**
   A child entering `awaitingApproval` is reported by `task_status` and ends a `task_wait` early with `needsInput`.
   It does not wake an idle lead, because only the user can answer an execution approval and a wake would spend a turn on nothing.
8. **RPC.**
   Add `taskInbox(taskId)` returning pending, retained and uncertain deliveries, and `resolveDelivery(id, "resend" | "dismiss")` for uncertain rows.
   No visual change in this milestone.
   Existing diagnostics already group dispatch counts by status and will show the new states.
9. **No flag.**
   This replaces an existing path, and the [pre-release rule](../../proposals/orchestration-v2.md#restart-and-rollout-evidence) says to replace superseded execution paths directly.

## Non-goals

Cross-machine delivery (M09), message channels between siblings (M11), compaction of large result batches (M10), any visual change.

## Verification

Real Orchestrator, SQLite, temporary Git repository and ReplayAdapter sessions, in the existing Orchestrator test suite:

- Three children finish while the lead is busy: one wake with three results, no extra turn.
- Lead stopped: results retained and readable, no wake.
- `task_wait` returns on completion within one change notification, and a second delegation proceeds while a wait is open.
- Daemon scope closed between claim and send, then reopened: no duplicate send, and the claim ends delivered, pending or uncertain by the rules above.
- Duplicate `finish`: one row.

Then the live suite reruns all three provider directions.
