# M04 scheduling

Status: approved 2027-01-01, with the waiting line under a task.

Milestone M04 from [delivery](../../proposals/v2/delivery.md), scheduling only.
The spending ledger comes later, before API keys are promoted or cloud machines launch.
Scenarios: A01, A25 and the scheduling half of V04 and V05 in [verification](../../proposals/v2/verification.md).

## What exists

- Every ready task starts at once. There is no limit on how many run.
- A task waits only for its dependencies, or for a checkout that another writer is using.
- Retries of one request make one task, and waiting tasks survive a restart.
- An agent can depend only on tasks it delegated, so agents cannot build a circular wait.

## Problems

1. **Starting many tasks is slow.**
   Setup runs one task at a time across the whole app.
   Measured on one Mac with replayed agents, real Git and SQLite, a tiny repository and one run per size:

   | Isolated tasks | All accepted | All working |
   | -------------- | ------------ | ----------- |
   | 1              | 3 ms         | 0.3 s       |
   | 5              | 3 ms         | 0.8 s       |
   | 20             | 14 ms        | 3.3 s       |
   | 40             | 39 ms        | 7.7 s       |
   | 80             | 79 ms        | 20.2 s      |

   A slow repository also delays tasks in other projects.
2. **A waiting task does not say why.** It reads "queued", whether it waits for another task, for a busy checkout or only for its turn.
3. **Two waits may never end.** Found by reading the code, not reproduced yet.
   - A task the user creates under a lead and also makes depend on that lead. The lead waits for its children.
   - A shared-workspace child of a lead that is working in that same workspace.

## Design

### Faster starts

- Let different projects prepare checkouts at the same time. Keep the steps that change one repository's refs in order.
- Within one project, run only the Git steps that need it one at a time. Database work and agent startup do not wait for them.
- Find where the time goes before changing anything. The growth from 165 ms to 250 ms per task suggests some work is repeated for every task.
- No limit on tasks, depth or predicted memory. A real failure such as a full disk fails that task with its reason and lets the others continue.

### Why a task waits

The daemon computes one reason when a task is read and never stores it: waiting for named tasks, or waiting for a checkout that a named task or chat is using.
`task_status` and `task_list` return it, and the task panel shows it.

### Waits that cannot end

Neither case can happen, so nothing is refused.
A lead waits only for children it delegated itself, and those cannot name the lead as a dependency or share its checkout as writers.
A test creates both of the user's cases under a running lead and sees each one start.

### Fairness

Starts alternate between projects, so 80 tasks in one project do not hold back one task in another.
Cancelling does not wait behind starts.

## Visual change, approved

The status in the task list stays as it is. One muted line appears under a waiting task:

- `Waiting for Add login form`
- `Waiting for Add login form and 2 more`
- `Waiting for this workspace. Fix footer is using it.`

## Done when

- 20 isolated tasks are all working in under 1.5 s and 80 in under 8 s on the same Mac and test. If Git itself makes that impossible, record the measured floor instead.
- One task in a second project starts without waiting for 80 in the first.
- 20 readers started from a new chat overlap, and each external wait is recorded. Run once live with a smaller number, to save quota.
- Each waiting reason is correct, also after a restart.
- Both endless waits are refused, or shown to be impossible.
- Cancelling during a burst stops the right tasks and starts none of them later.

## Not in M04

- Spending limits, reservations and usage accounting.
- Pausing on provider usage limits and resuming after a reset. That is M08.
- Stopping stuck agents. That is M08.
- Remote machines. That is M09.

## Result

Measured the same way as the table above, three runs each.

- 20 tasks: 1.4 s. 80 tasks: 4.9 to 5.1 s. One task in a second project: 0.7 to 1.2 s, started after the others.
- Half of the old time at 80 tasks was Git checks repeated for every existing workspace.
- Git 2.48.1 cannot add two worktrees to one repository at the same moment. It failed at four and at eight at once. So `git worktree` commands run one at a time per repository, and the rest runs side by side.
- In a large repository that one step includes writing the files, so its checkouts still follow one another.
