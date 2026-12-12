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
This authorizes a planning turn, one to three isolated workers and a summary run.
The lead returns a structured plan.
The daemon validates its size and assigns every worker the provider and model you selected.
The workers cannot request additional automatic workers through the plan.
The lead's planning turn can show completed while workers are still running.
Select the summary to inspect its dependencies and result.
Worker outputs are text reports and can be mistaken.
Review each branch and verify the actual changes before integration.

A parent relationship delivers results into the parent's mailbox.
**Wait for completion** adds a scheduling dependency and passes the dependency's result to the next agent.
Dependencies transfer text only.
Integrate prerequisite commits before starting work that needs their files in another checkout.
The scheduler permits four active starts or runs across the daemon and serializes tasks that share an execution workspace.
Ordinary chats and external processes are outside this scheduler.

## Supervision and recovery

Open the task chat to review an approval.
Message a running task to queue another turn.
Messaging a finished task creates a linked follow-up with bounded context.
Hand off a stopped or completed task to a different model in the same execution workspace.
The destination provider receives the task and a bounded text handoff, including prior results.
Native provider history stays with the original session.

Cancellation includes active descendants.
A failed dependency blocks downstream work until a successful retry.
After restarting, Octopus reconciles recorded turns and marks uncertain work interrupted.
Inspect files and chat history before retrying.
Retries start new sessions and may repeat external operations.

## Integration

Check conflicts lists overlapping paths in sibling worktrees.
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
