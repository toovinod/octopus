# Runtime ownership

The desktop shell, local execution daemon and account API have separate lifetimes. A working account API does not establish that a local provider can run. A web replay cannot establish that a packaged desktop can start its sidecar.

## One turn across the boundary

The [Tauri shell](../../apps/desktop/src-tauri/src/lib.rs) manages the daemon. [DaemonConfig](../../apps/daemon/src/config/DaemonConfig.ts) receives the production token over stdin and monitors the parent. The [web runtime](../../apps/web/lib/daemonRuntime.ts) asks Tauri for the connection and builds a shared RPC client. The development browser can instead use a build-time URL. Keep that URL out of production artifacts, traces and screenshots. [Socket validation](../../apps/daemon/src/rpc/RpcWebSocketRoute.ts) belongs to the daemon.

Follow [Composer](../../apps/web/components/Composer.tsx) → [store](../../apps/web/lib/store.ts) → [session contracts](../../packages/contracts/src/SessionRpcs.ts) → [RPC handlers](../../apps/daemon/src/rpc/SessionRpcHandlers.ts) → [SessionService](../../apps/daemon/src/sessions/SessionService.ts). A send targets a session. A queued message may be dropped before it starts. The provider's turn result arrives over the [event stream](streaming.md). A successful send alone cannot mark work complete.

## A chat paused by a usage limit

[SessionService](../../apps/daemon/src/sessions/SessionService.ts) owns the pause of every chat, including a helper's. The `limitPause` of the stored session is the only copy, and it is written with the event that caused it.

- One scoped fiber continues due chats. It reads the clock at least every minute, because timers stop while the Mac sleeps.
- Continue now and the timer both claim the pause in the database before they send, so only one message goes out.
- A send that fails is paused again. An automatic try counts even then, and after three without a completed turn it turns itself off and the chat waits for the user. Turning it on again allows three more.
- At startup, a chat cut off before its message was stored becomes `uncertain`. Only the user can continue it.
- Stopping the session turns its automatic continue off and keeps the pause. Daemon shutdown and the idle sweep leave it on.
- A chat whose account changed or is disabled at the reset has its automatic continue turned off.
- [UsageLimits](../../apps/daemon/src/sessions/UsageLimits.ts) owns the default for new pauses and each account's last reported windows. Only windows that refuse work are saved, so a restart still waits for their reset.

## Terms that change decisions

| Term                           | Consequence                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project and workspace          | A project identifies the repository. A workspace selects an in-place directory or worktree. Two chats there can change the same files.                                                       |
| Thread and session             | The current UI organizes conversations by Octopus session ID. A provider's native resume ID is separate. Never key a conversation globally by a native ID.                                   |
| Turn and attempt               | A session can serve several turns. A task attempt tracks an execution that can include follow-ups. Retrying a task can attach a new session.                                                 |
| Owning and execution workspace | The task appears under its owning workspace. Its commands can run in a different checkout. Resolve the execution workspace before opening files, inspecting a diff or attributing a process. |
| Account and local execution    | The [account API](../../apps/api/src/createApp.ts) serves auth. The [daemon](../../apps/daemon/src/server/DaemonServices.ts) owns local SQLite, processes, Git and agent execution.          |

## Changing a service

- Start with the existing domain service. Its transport should decode input, invoke the operation and translate failures. Put retries, trust decisions, recovery and concurrency in the service so every caller gets the same behavior.
- Change schemas with both sides of the wire. Check persisted payloads and old rows before tightening an enum or adding a required field. A decoder can fail at startup long before a new RPC arrives.
- Use the existing Effect layer graph for shared dependencies. Keep resources scoped to their actual owner. A dropped view releases its subscription. A task may still need its provider. Check cancellation during acquisition and after registration, including late callbacks.
- Give operations meaningful names with `Effect.fn`. Avoid a span per token. Preserve typed failures that callers can act on. [orInternalError](../../apps/daemon/src/rpc/orInternalError.ts) maps selected internal failures for ordinary and streaming handlers. Task RPCs use the orchestrator's TaskError boundary. Review what the underlying logger receives before attaching a cause.
- Follow [Writing Effect code](effect.md) for functions, errors, logs, traces and the static checks.
- Serialize conflicting writes at the owning service. Keep external I/O outside database transactions. Identify what can be retried after a crash and what needs reconciliation. [Tasks](tasks.md) has the concrete cases.

## Logs, traces and metrics

[Observability](../../apps/daemon/src/observability/Observability.ts) writes two files in `<dataDir>/logs`.
The daemon creates that directory at startup, readable only by the user.

| File                  | Content                                                | Kept             |
| --------------------- | ------------------------------------------------------ | ---------------- |
| `daemon.log`          | One JSON line per log entry                            | 5 files of 5 MB  |
| `daemon.trace.ndjson` | One JSON line per finished span, and the metrics lines | 5 files of 10 MB |

- A full file is renamed to `<name>.<time>.<writer>` and the oldest one is deleted. A restart continues the current file.
- Lines wait in a bounded buffer. When it is full the newest are dropped, and a `dropped` line says how many.
- Shutdown gives the last lines one second to reach the disk. A full disk or a blocked folder loses lines and never stops a turn or the start.
- [Metrics](../../apps/daemon/src/observability/metrics.ts) are turn duration by agent and outcome, whose count is the number of turns, and the queue wait of tasks by agent. A summary is written every five minutes and at shutdown if something changed.
- Setting `OCTOPUS_OTLP_URL` also sends the same filtered data to `/v1/logs`, `/v1/traces` and `/v1/metrics` under that URL. Without it no network code runs.

Everything passes [safeFields](../../apps/daemon/src/observability/safeFields.ts) before the files and the exporter.
Only field names on its list stay, and only as a number, a boolean or a short word without spaces or slashes.
Paths, branch names, URLs, commands, output and provider text are never allowed, because they name the user's work.
An error is written as its type, a message built from allowed fields and the file and line in our source.

To add a field, check every place that sets that name, confirm the value can never hold user or provider text, and add the name to `allowedFields`.
Prefer an ID or a code over a name.
The privacy test in [DaemonServer.test.ts](../../apps/daemon/src/server/DaemonServer.test.ts) runs a turn with marker texts and must stay green.

## Persistence

Follow [migration instructions](../../CONTRIBUTING.md). The packaged daemon embeds SQL through [embeddedMigrations](../../apps/daemon/src/database/embeddedMigrations.ts). Its [consistency check](../../apps/daemon/src/database/embeddedMigrations.test.ts) compares migration metadata with the folder. It cannot prove an old task still decodes. Open a populated disposable prior schema, migrate, reopen and inspect history, attachments, task attempts and receipts. Verify a new database separately.

## Local V2 decisions

[Contracts](../../packages/contracts/src/OrchestrationV2.ts) define the M01 identity and control schemas. Only operations merged into [DaemonRpcs](../../packages/contracts/src/DaemonRpcs.ts) are callable. The optional health advertisement lets [discoverDecisions](../../apps/web/lib/daemonRuntime.ts) decline unsupported protocols. Version 2 currently advertises project labels, receipt lookup and projection reads. Provider management, policy editing and remote launches have no V2 RPC here.

For an isolated test project, negotiate version 2 and take the environment from the reply. Call `setProjectLabel` with that version, environment, projectId, requestId, expectedRevision (initially zero) and label. Null clears the label. This is independent metadata with no visual control or effect on repository files. Reuse a key only for the same intent. Read `decisionReceipt` by version, environment, projectId and requestId after lost acknowledgment. An accepted receipt may precede projection. Read `decisionProjection` for the applied revision, watermark, label and pending or uncertain counts. An uncertain operation requires inspection.

[DecisionStore](../../apps/daemon/src/orchestration/DecisionStore.ts) uses the local authenticated desktop principal. SQLite owns the environment ID and writer epoch. Each event is also its immutable receipt. Acceptance and effect insertion commit together. A daemon-owned worker coalesces wakeups and applies local effects in revision order. At startup the store fences older owners, reconstructs the last applied labels and reclaims unfinished local claims. Sending becomes uncertain. The scoped launch reservation is internal storage only. Existing task execution still uses [TaskStore](../../apps/daemon/src/orchestration/TaskStore.ts).

The local database checks its migration journal against the embedded sequence before applying pending changes. Investigate a mismatch in an isolated copy. Never delete a developer database to force startup.
