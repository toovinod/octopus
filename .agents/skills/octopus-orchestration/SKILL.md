---

name: octopus-orchestration
description: Diagnose Octopus delegation, dependencies, handoff, worktree isolation, duplicate execution or lost results across restarts.
---

# Octopus orchestration

Read the [area guide](../../../docs/internals/tasks.md) and check its source paths against the current checkout.

First classify the entry point. A lead tool, a user task control, an ordinary chat provider switch and a native subagent have different authority. Check whether the child is owned by the active lead session. For missing edits distinguish a dependency from a checkout source, then compare the reviewer HEAD with the intended commit.

Build a timeline by lead session, request ID, child task, attempt, execution workspace and delivery. Compare the receipt, task state, provider events and actual Git diff. Identify the last confirmed transition before considering a retry.

Use temporary SQLite and a disposable Git repository. Exercise one relevant interruption such as lost acknowledgement, process exit during dispatch or cancellation during setup. For a receipted operation reuse its original scoped ID and payload. Check that this retry cannot create duplicate work and a stale response cannot finish a newer attempt.

For a handoff compare the source revision and selected context with what the destination actually receives. Check parent notification after the lead becomes idle. Report uncertain dispatch explicitly. Treat [V2](../../../docs/proposals/orchestration-v2.md) as a proposal.
