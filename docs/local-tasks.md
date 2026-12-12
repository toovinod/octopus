# Local tasks

Open **Tasks** in a workspace side panel and select **New task**.
Select a provider, model and instructions.
A shared task runs in the current folder.
An isolated task starts in another worktree at the source branch's committed HEAD.
Uncommitted edits stay in the source folder.
A trusted project is required for automatic worktree creation.
Octopus waits for workspace setup before starting the provider.

## Teams

Select **Let the lead plan and delegate** and choose the worker provider and model.
The lead keeps its own provider session and can continue working while isolated children run.
Codex exposes dynamic tools and Claude uses an in-process MCP server.
Only the current lead session can call these tools on its own delegated children.

| Tool                       | Behavior                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate_task`            | Start an implementation, research or review task. Supply a unique request ID and optionally earlier child dependencies or a completed source task. |
| `task_list`, `task_status` | Inspect assignments and status.                                                                                                                    |
| `task_wait`, `task_result` | Wait up to 30 seconds or read a result. Reading a result suppresses a duplicate notification.                                                      |
| `task_message`             | Queue a follow-up in the worker session, including after it finishes.                                                                              |
| `task_cancel`              | Stop a child. User-created descendants require user intervention.                                                                                  |

A child result that the lead has not read returns automatically when the lead becomes idle.
The lead decides when to request a review or redirect a worker.
Reviewers start from the source worker’s committed HEAD when a source task is supplied.
Uncommitted edits stay behind. Codex research and review use read-only mode and Claude uses plan mode.
A completed turn can still report failure to achieve the objective. Check the result and actual branch before integrating.

A parent relationship delivers results into the parent's mailbox.
**Wait for completion** adds a scheduling dependency and passes the dependency's result to the next agent.
Dependencies transfer text only.
Integrate prerequisite commits before starting work that needs their files in another checkout.
The scheduler serializes tasks that share an execution workspace. The default concurrency uses available CPU parallelism with a minimum of two and a maximum of six.
Set `OCTOPUS_TASK_CONCURRENCY` to override it (2–32). Starting a lead reserves room for a worker.
Team limits apply to automatic delegation per lead session. Each provider turn can consume subscription or API quota.
Ordinary chats and external processes are outside this scheduler.

## Supervision and recovery

Open the task chat to review an approval.
Message a running task to queue another turn.
Messaging a finished task creates a linked follow-up with bounded context.
Hand off a stopped or completed task to a different model in the same execution workspace.
The destination provider receives the task and a bounded structured handoff with session provenance, recent chat excerpts, results, dependencies, child reports and isolated workspace changes.
Native provider history stays with the original session.

Cancellation includes active descendants.
A failed dependency blocks manually scheduled downstream work until a successful retry. Automatic dependents report failure to the lead so it can replan.
After restarting, Octopus reconciles recorded turns and marks uncertain work interrupted.
Inspect files and chat history before retrying.
Retries start new sessions and may repeat external operations.

## Integration

Check conflicts previews Git merge readiness and lists overlapping paths in sibling worktrees.
For conflicting commits, choose **Resolve conflicts** to start another worker in a fresh copy of the task branch. It receives the target commit and instructions to merge there. Verify its work before integrating the resolution.
The integration command checks the actual Git merge separately.
Commit edits in the isolated workspace first.
Both workspaces must be clean, trusted and idle.
Divergent branches use an unsigned local merge commit attributed to Octopus.
Use your own Git workflow if you require signed commits.
No remote push happens during integration.

A checkpoint branch uses the file snapshot from before the selected user message.
The new chat receives up to 12,000 characters from the preceding user and assistant messages.
Attachments, tool events and native provider state stay in the original chat.
Compare the result and cherry-pick the desired changes manually.
Direct checkpoint integration is disabled because it can undo commits made after the snapshot.

## Local persistence

SQLite records task events, per-attempt runs, pending dispatches and request receipts.
The supervision stream starts with current tasks and the latest 200 events, then sends incremental changes.
A restart restores projections and can resume launches that have not been dispatched. An unconfirmed provider send requires inspection because repeating it may duplicate external actions.
Request IDs deduplicate repeated submissions. Reusing an ID with a different payload is rejected.
Worktree archival requires a clean integrated branch and retains the branch for restore. Legacy worktrees without ownership markers require manual Git handling.

Choose **Inspect run history** to page through persisted attempts and inspect launch, message and result delivery counts. Each request returns up to ten attempts.

## Live verification

From the repository root, run `OCTOPUS_LIVE_CODEX_MODEL=gpt-6.3-astra bun test apps/daemon/src/orchestration/Orchestrator.live.test.ts` with a model available to your account.
The opt-in test uses the installed Codex CLI and consumes subscription quota. It runs in a disposable Git project with an isolated daemon database, checks duplicate submissions and verifies a second lead turn from a real worker notification.
