# M07 task control

Status: approved 2027-01-01, with the two Message buttons.

Milestone M07 from [delivery](../../proposals/v2/delivery.md).
Scenarios: A01 to A05 and V03, V04, V06, V10 and V12 in [verification](../../proposals/v2/verification.md).

## What exists

- Any chat can start helpers on either provider, choose the provider, model and effort for each, and keep working.
- A lead can list, check, wait for, message and cancel its helpers, and start a review of finished work.
- Results return to the lead by themselves, once, and survive a restart.
- A helper can start its own helpers only when it was told to.

## Problems

Found by reading the code, not reproduced yet. Reproduce each one first.

1. **A lead cannot correct a working helper.**
   `task_message` waits until the helper's turn ends, so a wrong direction runs to the end first.
   Messages are refused while the helper is starting or waiting for an approval.
   Message in the task panel has the same limits. The helper's own chat can already send into a running turn.
2. **A lead cannot retry a failed helper.**
   It has to delegate again, which loses the helper's checkout and the work in it. Only the user has Retry.
3. **A lead cannot stop a helper that has working helpers of its own.**
   `task_cancel` refuses if any child is active, even children that the helper started itself.

## Design

### Redirect

- New tool `task_redirect` with `taskId`, `text` and `requestId`.
  It sends into the running turn through the same path the chat uses to steer, which both adapters support.
- The reply says what happened: `steered` when the agent took it during the turn, `queued` when it waits for the next turn.
- If the turn ends first, the message waits for its own turn. If nobody can tell whether it arrived, it is marked uncertain and never sent again by itself.
- While the helper is starting or waiting for an approval, the message is kept and sent afterwards. A lead never answers an approval. Only the user does.
- `task_message` keeps its meaning: after this turn.

### Retry

- New tool `task_retry` with `taskId`, `requestId` and optional `text` for what to do differently.
- Only for the lead's own helpers that failed, were cancelled by the lead or were interrupted. A helper the user cancelled stays cancelled.
- Same provider, account, model and checkout, as a new attempt. Another provider still needs a new delegation, so an account never changes silently.
- The stopped session must be gone before the new attempt uses the checkout.
- Helpers that failed only because this one failed are listed in the reply, so the lead can retry them too.

### Stop

- `task_cancel` stops the helper and everything that it started, at any depth.
- It is refused only when a task the user created is active below it, and the reply names that task.
- Nothing below a stopped helper may start afterwards, including a child created at that same moment.

### Task panel

Message on a running task offers two buttons, **Send now** and **Send after this turn**.
On any other task it stays as it is.

## Left out

- **Tools for questions and answers between agents.** A helper can already end its turn with a question, and the lead answers with `task_message`.
- **Deadlines and stuck agents.** M08.
- **Pause and resume for usage limits.** M08.
- **Stopping only the current turn or tool.** Redirect covers the need.
- **Agents answering approvals.** Not wanted.
- **Spending limits.** The ledger, later.

## Work split

1. Redirect and the message delivery states. Opus.
2. Retry and stop, which share the session shutdown. Astra.
3. Task panel buttons, tool descriptions and docs. Opus, after 1.

Neon and Astra review the merged result.

## Done when

- Tests with real Git, SQLite and services cover: a redirect during a turn, one that loses the race with the turn's end, one during an approval, and a restart in the middle of one.
- A retried helper continues in its old checkout with its files intact.
- Stopping a helper with two levels below it stops all of them, and a child created at the same moment does not run.
- Repeating any of the three calls with the same `requestId` acts once.
- Live, once each: a Codex lead redirects, retries and stops a Claude helper, then the same with the roles swapped. Both also finish with a review from the other provider.

## Result

- Live with Claude Code 2.1.358 and Codex: a lead redirected, stopped and retried a helper, then had the other provider review the work. It passed with each of them as the lead, in 109 and 98 seconds.
- The first live run found a bug that also affected steering a Claude chat by hand. When Claude takes a message into a turn that is running a tool, it sends one result for both messages. Octopus waited for a second one, so the turn never ended.
- A redirect also reports `sent` when it got its own turn and `notSent` when the task ended first.
- If a helper finishes while it is unknown whether a redirect arrived, its result says so.
- A lead cannot stop work that belongs to a user-created task below its helper, also after that task ended.
