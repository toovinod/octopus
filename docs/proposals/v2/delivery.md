# V2 implementation sequence and release gates

Architecture only. This is a proposed order of independently mergeable changes. Each change must be safe while disabled. P0, P1 and P2 all belong to V2. The [verification IDs](verification.md#acceptance-matrix) specify the required tests and end-to-end evidence for each gate. An implementation can merge behind a disabled flag before its live evidence exists. It cannot be marked ready or enabled by default on that basis.

Verification cases span milestones. At each gate exercise the named slice through the real boundary available there. For example, M06 can verify delivery claims across a daemon restart. M07 must repeat those races through live adapters. M07 supplies a bounded handoff from the selected transcript and verified source before M08 can change providers. M10 adds incremental compaction. M17 reruns the combined matrix including interactions between parallel changes. A pending downstream check remains explicitly unverified.

## Ownership and dependency graph

Existing file names below are relative to [daemon sources](../../../apps/daemon/src), [contracts](../../../packages/contracts/src) or [web](../../../apps/web). New module names denote proposed responsibilities, not existing imports or a requirement to split every responsibility into a file. For each milestone, local schema changes use database/schema.ts and reviewed generator output. RPC changes are versioned Effect schemas under contracts. Integrate through rpc/DaemonRpcHandlers.ts and server/DaemonServices.ts in a serialized wiring change. One owner sequences schema, migrations, root RPC registry and startup layer edits. No parallel writers to those files. Keep client changes separate and subject to design approval.

```mermaid
flowchart LR
  A[M01 contracts] --> B[M02 durable commands]
  A --> C[M03 providers]
  B --> D[M04 admission]
  B --> E[M05 checkout]
  B --> F[M06 inbox]
  C --> G[M07 dynamic execution]
  D --> G
  E --> G
  F --> G
  G --> H[M08 recovery]
  H --> I[M09 Connect]
  H --> J[M10 context]
  F --> K[M11 collaboration]
  G --> K
  E --> L[M12 settlement]
  G --> L
  I --> M[M13 clients and diagnostics]
  K --> M
  H --> N[M14 workflows]
  J --> N
  K --> N
  N --> O[M15 schedules]
  N --> P[M16 triggers]
  M --> Q[M17 release]
  L --> Q
  O --> Q
  P --> Q
```

Run M02 and M03 in parallel against frozen M01 interfaces. M04, M05 and M06 own separate admission, repository and inbox logic. M07 integrates those slices before any new child dispatch. M08 owns local recovery and M09 the peer protocol. Develop against the same reconciliation contract. M10, M11 and M12 own context, messaging and settlement respectively. M13 can start read-only projections before peer integration. M15 and M16 share M14 invocation contracts but own independent source adapters. M17 depends transitively on all prior gates. Publish contract revisions before consumers. No dependency grants runtime authority. A remote, workflow or scheduled route stays disabled until every subsystem it invokes is verified, including M09 for remote execution.

## P0 checklist

### M01 — Define identities and protocol boundaries

Current slice — [local V2 decisions](../../internals/runtime.md#local-v2-decisions) provides typed identities and capability discovery. Control and provider schemas do not authorize execution. Full A21 and A23 require subsequent provider and workspace work.

- [ ] Define environment, thread, task, attempt, run, command and grant identity, typed errors and protocol mismatch handling. No dependencies. Inspect TaskRpcs.ts, AgentSession.ts, DaemonRpcs.ts and lib/daemonRuntime.ts. Add contract codecs and capability negotiation.
- DB unchanged. RPC adds read-only version negotiation and feature flags. Client treats absent capability as unavailable. Reject newer unknown writes and malformed target IDs before mutation.
- Version the [application controls](tools.md#user-and-daemon-controls) alongside the agent contracts. Model output cannot set policy through chat text.
- Freeze [identity boundaries](identity.md) and [registry shapes](tools.md#registry-and-destination-contracts). Include absent account, plain folder, machine grant, binding generation and unknown capability fixtures. A21, A23.
- Done when V01 decode tests and V21 protocol checks against a real daemon detect incompatible peers and reject unsupported transitions. No new execution path.

### M02 — Commit decisions and reconcile effects

Current slice — project labels exercise the durable path over authenticated local RPC. The launch reservation stores a binding reference and policy revision without launching a provider. External acceptance reconciliation, agent-tool transport checks and child delivery remain downstream gates. Recheck V01 and V02 at those boundaries.

- [ ] After M01 extend orchestration/TaskStore.ts and database/LocalDatabase.ts with DecisionStore, EffectOutbox and Reconciler. Introduce receipt digests, aggregate revisions, snapshots, effect generations, timer indexes and writer epoch. Initialize clean V2 storage transactionally.
- RPC adds authorized command lookup, projection watermark and recovery status. Client distinguishes accepted from applied. Start with a local reversible metadata operation. Handle database contention, lost acknowledgements, expired owners and unknown sends.
- Persist immutable binding references, policy revisions and scoped launch receipts. Test loss of account API during local restart, A20–21. Keep cloud tables outside local startup.
- Done when V01, V02 and interrupted V21 startup prove one committed intent, deterministic read-model reconstruction and a fenced prior writer in real SQLite.

### M03 — Project-enabled provider instances

**In progress.** [Current routing](../../internals/providers.md) includes named local subscriptions, isolated directories, model and effort checks, usage windows and credential generations. Replay covers concurrent starts and both cross-provider directions. Native discovery observed authenticated defaults, signed-out private profiles and Codex reset windows. The [live suite](../../../apps/daemon/src/orchestration/Orchestrator.live.test.ts) passed Codex to Codex, Codex to Claude and Claude to Codex delegation with Codex CLI 0.179.0 (gpt-6.3-astra) and Claude Code 2.1.352 (claude-sonnet-5-5) on one subscription account each. Claude reported context usage and a rate limit window during those turns. Keep the live gates open for concurrent signed-in accounts and external login changes, which need a second account per provider.

- [ ] After M01 extend agents/AgentAdapter.ts, agents/CredentialStore.ts, SessionRpcs.ts and lib/providers.ts. Add InstanceRegistry, SelectionPolicy and capability adapters. Persist project enablement, account references, billing routes and catalog revisions. Preserve original keychain bindings.
- RPC exposes provider_capabilities and authorized project enablement. Settings and pickers will display instance, auth, quota and unsupported options. Block ambiguous accounts and disabled targets. Never probe by purchasing a turn.
- Split SessionService model cache and credential lookup by instance and auth epoch. Implement private profile provisioning, desktop global defaults, project overrides and preferred targets. Verify A06–07 and A22 before enabling each adapter combination. Registry logic can parallel M02, storage integration needs its transaction API.
- Done when V03 discovery and real Codex/Claude selection match the reported targets and disabled and stale cases transmit nothing. Mixed child dispatch completes at M07.

### M04 — Dependency scheduling, workspace coordination and authorized spending

**Scheduling slice local.** See the [design](../../superpowers/specs/2027-01-01-m04-scheduling-design.md).
Checkouts of one project are prepared side by side, projects do not hold each other up, and a queued task says what it waits for.
On one Mac with replayed agents and a tiny repository, 80 isolated tasks were all working after about 5 seconds, down from 20, and a task in another project started after about 1 second.
Live with Codex CLI 0.180.0, one chat ran four readers at the same time and returned their answers in order.
Still open: the spending ledger, grants and quota windows, live runs beyond four readers, and the frame, memory and disk figures A25 asks for.

- [ ] After M02 extract admission decisions from orchestration/Orchestrator.ts into Admission and BudgetLedger. Persist grants, lineage, dependency edges, reservations, quota windows, resource observations and fair queue state.
- RPC adds budget inspection and user-authorized extensions. Client shows blocked reason, estimated versus unavailable usage and current headroom. Handle cycles, impossible waits, credit exhaustion, duplicate charges and crash holds.
- Enforce grants, cancellation and compatible workspace access. Expose host pressure as telemetry only. Neither predicted resources nor task counts affect readiness.
- Dispatch ready work fairly without child, depth, host prediction or tool-count gates. Preserve typed dependency, ownership, external throttle and actual exhaustion evidence. A01 and A25.
- Done when V04/V05 prove instruction-controlled nesting and fair concurrent launches from chat across restart, with duplicate suppression and atomic accounting for authorized spending.

### M05 — Revision-safe workspaces

**Current slice local.** See the [design](../../superpowers/specs/2027-01-01-m05-safe-workspaces-design.md) and [what a review covers](../../internals/tasks.md#what-a-review-covers).
Readers can get a snapshot of uncommitted work, folders open without Git, and integration is bound to the commits that were checked and reviewed.
Real Git and SQLite tests cover a moved branch, conflicting children, a checkout and a merge killed midway, and outdated reviews.
Live with Codex CLI 0.180.0 and Claude Code 2.1.358: snapshot reviews passed in both directions, both CLIs answered in a folder without Git, and Codex read-only mode denied a direct edit, a shell write and a write through a symbolic link.
That last run first exposed a user setting, `approvals_reviewer = "auto_review"`, that let Codex approve its own edit. Octopus now overrides it.
Still open: the "verify candidate" step (test the merged result before it reaches the branch), managed isolation for A23, secondary tool writes for A10, and native rollback.

- [ ] After M02 extend orchestration/TaskWorktrees.ts, workspaces/WorkspaceLock.ts and git/GitService.ts. Add CheckoutClaims, ArtifactManifest and IntegrationPlan. Persist source hashes, checkpoints, ownership markers, conflicts, independent review verdicts and effect receipts.
- RPC adds prepare, inspect, verify candidate and approved apply. Client identifies the actual checkout, stale reviews and dirty-file exclusions. Preserve existing file-only restore. Gate combined native rollback by capability.
- Update projects/ProjectService.ts to open folders without Git. Add WorkspaceProof and SnapshotManifest. Persist source generation and enforcement evidence. Expose preview and stale-review status. Require A08–11 and A23 including managed isolation.
- Done when V06 passes against real Git including interrupted setup, moved branch, failed restore and conflicting agents. No silent cleanup.

### M06 — Durable delivery core

**Current slice local.** The [task store](../../../apps/daemon/src/orchestration/TaskStore.ts) keeps one result row per child attempt and completion ID. Results for a stopped or switched lead are retained and readable. Pending results are claimed as one bounded wake generation. A restart marks a claimed wake sent only when its generation appears in the lead history, and otherwise reports it uncertain for the user to resend or dismiss over `taskInbox` and `resolveDelivery`. `task_wait` follows store changes and reports a child awaiting approval. Real SQLite and replay sessions cover these cases. The live suite passed all three provider directions on this code, with one unexplained 240 second timeout in Codex to Claude that did not recur in four reruns. All three directions passed again with Codex CLI 0.180.0 and Claude Code 2.1.358. A restart that cannot confirm a follow-up message lists it in `taskInbox` and interrupts a task that would otherwise report its earlier answer. Questions, explicit acknowledgement RPCs, channel sequences and V10 answer races remain open for M07 and M11.

- [ ] After M02 isolate task delivery in orchestration/TaskStore.ts and session intake in sessions/SessionService.ts. Add Inbox and WakeClaims with channel sequence, recipient receipt, completion ID, pending question and generation rows.
- RPC adds result read, explicit consume, acknowledgement, question lookup and bounded waits. Lead and child views can share one request. Handle duplicate wake, stale callback and user input arriving during claim.
- Bind inbox acknowledgments to task and generation. Preserve undelivered results through switch and restart. A18, A20.
- Done when V12 crashes and V10 answer races on real services preserve one result identity and do not send another paid turn on ambiguous acceptance.

### M07 — Dynamic execution and cancellation

**Task control slice local.** See the [design](../../superpowers/specs/2027-01-01-m07-task-control-design.md).
A lead or the user can redirect a working helper, retry it in place and stop it with everything below it.
Verified live once with Claude Code leading Codex and once with Codex leading Claude Code.
Still open: questions between agents, resume, deadlines, grants and the full combined matrix.

- [ ] After M03–M06 wire agents/TaskTools.ts, orchestration/Orchestrator.ts, agents/makeAgentSession.ts and both adapter transports to Dispatch, AttemptSupervisor and ToolRegistry. Store task intent, frozen target, execution binding, run history, descendant grants and stop epochs.
- RPC enables delegate, list, status, wait, result, message, redirect, review, handoff, question, respond, retry, resume and scoped cancel plus agent capabilities. Client shows the acting provider and live attempt. Enforce deadlines, early stop, authority intersection and independent review. Hold uncertain acceptance.
- Expose delegation from both ordinary chat transports with optional per-child choices and no setup. Enforce scoped coordination at daemon entry. Run A01–05 and repeat M03–06 through the full path.
- Done when V03, V04, V06, V10 and V12 pass through both providers with concurrent workers and a lead that continues, waits, redirects and reviews. Include a child appearing before its parent view loads.

### M08 — Quota, explicit switching and stall recovery

**Limits and silent agents slice local.** See the [design](../../superpowers/specs/2027-01-02-m08-limits-and-stuck-agents-design.md).
A task or chat that reaches a plan limit pauses, keeps its work and continues by hand or by itself after the reset, and an agent that has been silent for 10 minutes says so.
Replayed agents and real SQLite cover the pause, a restart, a late reset and two attempts to continue at once.
A real provider limit and its reset are unverified.
Still open: switching an ordinary chat to another provider, automatic routes, retries after other failures and loop detection.

- [ ] After M07 extend agents/makeAgentSession.ts, processes/ProcessRegistry.ts and both provider adapters. Add FailureClassifier, RecoveryPolicy and Watchdog. Store cooldown buckets, failure evidence, retry generations, visited routes, minimal transfer manifests and owned process identity.
- RPC adds pause/recovery policy, inspect, manual retry, cancel recovery and resolution. Client distinguishes failed quota runs, legitimate waits and a required switch decision. Recover after crashes without crossing pins, repeating uncertain work or killing a reused PID.
- Store global and thread preferences, one-shot intent, snooze, reset and target generation. Route explicit composer switches through recovery.control. Require V07/V08 switch races before enabling recovery.
- Compare original account, auth continuity, provider instance and actual options at timer claim and immediately before effect. A16–18 must reject stale wakes and preserve completed results.
- Done when V02 and V07–V10 demonstrate automatic authorized recovery, isolated sibling progress, bounded shutdown, safe reconstruction and no wake after stop. Leave unproven provider-specific automatic routes disabled.

## P1 checklist

### M09 — Octopus Connect and remote execution

- [ ] After M08 extend rpc/RpcWebSocketRoute.ts, workspaces/WorkspaceService.ts and lib/daemonRuntime.ts. Add PeerLink, DestinationExecutor, TransferStore and a vendor-neutral allocation interface. Store paired identities, mappings, launch receipts, offline escrow, transfer digests and stop cursors.
- RPC exposes environment_list, scoped discovery, binding, control, streaming, transfer and receipt inspection per [machine protocol](../machines.md). Clients show true destination and disconnected status. Handle lease expiry, duplicate launch, destination loss and partial transfer.
- Ship code, QR and SSH onboarding, HTTPS and Tailscale reconnect, host-local authentication and independent peer execution. Gate the Boat.dev adapter separately on V11/V14 persistence and idle suspension.
- Merge in order. A ships signed headless install, drain and rollback. B extends packages/auth, packages/db-cloud and apps/api with device bindings and grant revocation using existing Better Auth sessions. C adds authenticated direct and relay transport, remote PTY, repository and snapshot transfer, destination receipts and offline reconciliation. D adds Boat.dev provisioning and spend reconciliation behind an independent flag. A12–15, A19, A24, A26–28 gate the relevant slice. Local paths must still pass A21.
- Done when V11 and remote V10 pass on two machines. A managed sandbox additionally needs a verified lifecycle, cost, deletion and isolation trial before vendor enablement. No hard dependency on a cloud vendor for paired hosts.

### M10 — Portable memory and compaction

- [ ] After M08 extend sessions/SessionService.ts and agents/AgentAdapter.ts. Add ContextPlanner and SummaryAdoption. Persist manifests, source cursors, memory versions, omissions, native preparation references and injection receipts.
- RPC exposes transfer preview, compaction status and authorized retry. Client surfaces omitted material and fit failures. Handle interrupted compaction, stale summaries, context overflow and incompatible native handles.
- Add provider settings, return and cache triggers, manual /compact and authorized reconstruction. Require V13 privacy checks.
- Recheck content authorization per recipient and account after changing providers. A18 must retain unanswered questions and exclude private profile state.
- Done when V13 and V08 verify long-conversation continuity on live provider switches and a restart during adoption leaves original evidence readable.

### M11 — Collaboration, templates and background work

- [ ] After M06 and M07 extend agents/TaskTools.ts, orchestration/Orchestrator.ts and workspaces/ScriptRunChanges.ts. Add RoleResolver, Channels, BackgroundJobs and NotificationDelivery. Persist immutable templates, channel grants, job ownership, notices, acknowledgements and wake subscriptions.
- RPC exposes bounded message history, role discovery, job wait/inspection and notification acknowledgement. Client separates user attention from automatic continuation. Handle revoked sibling access, lost native jobs and duplicate background completions.
- Bind role preferences to project rules and notifications to logical inboxes across machines. A03, A20.
- Done when V12, V14 and V17 demonstrate idle and busy lead behavior, durable offline notices, review redirection and role validation through a real daemon.

### M12 — Manual settlement and authorized scripts

- [ ] After M05 and M07 extend workspaces/runRunScript.ts, lib/threadShelf.ts and TaskRpcs.ts. Add Settlement and HookRunner. Persist organization generation, manifest approvals, hook attempts, output references and cleanup plans.
- RPC adds settle, reopen, hook inspection, cancel and retry. Client separates PR state, settlement and script outcomes. Handle failed validation, timeout, untrusted edits and unsafe cleanup.
- Resolve scripts against the approved machine and checkout revision. A19 must block newly revoked script launches without deleting files.
- Done when V15 verifies real project scripts, worktree preservation and duplicate settlement recovery. Reopening never implies file rollback.

### M13 — Client synchronization and diagnostics

- [ ] After M09 and M11 extend lib/store.ts, lib/chatReducer.ts, components/TeamActivity.tsx and components/ChatView.tsx. Add ScopedSubscriptions, ExecutionViews and DiagnosticExport. Store compact projection snapshots, stream epochs and retention watermarks. Add bounded telemetry buffers.
- RPC exposes overview, detail, trace, sanitized report and paged evidence feeds. Client preserves per-attempt focus, drafts and anchor. Handle missing ancestors, overflow, obsolete cursors and exporter failure.
- Add storage controls and a restartable cleanup journal. Require V16/V21 retention boundaries before cleanup is enabled.
- Expose Agents, Tasks, Machines and Provider instances. Derive grouping from task ancestry. Exercise offline and revoked states, A15, A19, A25–27.
- Done when V16 and the performance gates cover packaged desktop navigation, an offline peer and a high-volume tree without leaking data. Basic trace IDs and counters start at M01.

## P2 checklist

### M14 — Validated workflow execution

- [ ] After M08, M10 and M11 extend orchestration/Orchestrator.ts and DaemonRpcs.ts. Add WorkflowSchema, DefinitionStore and StepDecider. Persist immutable definitions, invocation keys, step attempts, variables, evidence, gates and signal claims.
- RPC exposes workflow_run, workflow_status, workflow_control and workflow_cancel. Client can inspect dependencies, results, approvals and paused work. Handle invalid graphs, branch failure, exhausted loops, lost signals and nested cancellation.
- Persist mode defaults and enablement grants. Compare authority on version change. Require V18 grant reuse and V20 escalation rejection before unattended launch.
- Freeze per-step instance and workspace proof. A29 checks authorization drift. Remote steps additionally depend on M09.
- Done when V18 runs the entire example through real tasks and Git with a disposable authorized forge target for publication. Replaying the journal produces no new external effects.

### M15 — Durable schedules

- [ ] After M14 extend server/DaemonServices.ts and ProjectRpcs.ts. Add SchedulePolicy and OccurrencePlanner using M02 timers. Persist schedule versions, timezone policy, cursor, overlap state and occurrence history.
- RPC adds schedule_task, schedule_list and schedule_control. Client distinguishes saved schedule from running task and displays missed reasons. Handle DST, offline daemon, overlap and revoked grants.
- Revalidate the recorded owner and route after downtime. A29 must not substitute the foreground login.
- Done when V19 passes with deterministic clocks and a stopped/restarted process. A suspended schedule cannot launch a new occurrence.

### M16 — Event triggers

- [ ] After M14 extend server/DaemonServer.ts and ProjectRpcs.ts. Add TriggerInbox, SourceVerifier and FilterPolicy. Store source grants, digest receipts, cursors, causation depth and expiry.
- RPC adds source administration, authorized replay and trigger history. External delivery requires a separately authenticated ingress. Never expose the existing loopback RPC as a public webhook. Client explains rejected or suppressed events.
- Reject trigger payloads that inject provider, account, environment or grant choices. A29.
- Done when V20 and V18 survive duplicate deliveries, invalid signatures, feedback loops and a crash between durable ingestion and dispatch.

### M17 — First release and recovery

- [ ] After M12, M13, M15 and M16 exercise database/LocalDatabase.ts, orchestration/TaskStore.ts, server/DaemonServices.ts and lib/store.ts on a fresh install. Verify the V2 schema, indexes and single-writer fencing.
- RPC reports protocol and capabilities. Show unsupported versions and recovery failures without silently resetting storage. Test interrupted initialization, stale daemon ownership, disk pressure and remote reconnect.
- Run [A01–29](verification.md#conversation-and-machine-scenarios) on clean and populated V2 fixtures. Confirm default policies and verify retention across restart.
- Done when V21 and applicable release and performance gates pass. Keep unsupported capabilities disabled and document evidence per adapter.

## Pre-release storage boundary

No public installations require conversion. Change schema, wire types and internal identifiers together as needed. Omit legacy readers, backfills, old worker preferences, compatibility writers and team ID aliases. Follow the repository schema generation rules. This decision does not authorize rewriting applied databases or deleting local projects, authentication, worktrees or sessions.

Use an isolated V2 data root for incompatible development builds. Refuse an incompatible store before writing. Never run competing builds against the same active workspace. Before reverting a build, stop admission, fence dispatch and reconcile outstanding provider, Git and remote effects. Keep the V2 store for inspection. A binary rollback cannot undo external effects. Retain protocol negotiation for independent machines and signed daemon upgrades.

## Decisions still open

Boat.dev, independent remote execution, pairing methods, retention defaults and recovery behavior are confirmed. These remaining items concern implementation and release evidence.

### Approved direction and deferred policy

- M09 Connect — prefer direct connections and offer an Octopus-operated relay with optional self-hosting. Confirm hosting costs and metadata handling before deployment.
- M09 account deletion — agree on the required billing and deletion records and their retention before enabling paid accounts.
- M14–M16 — ship version-controlled project-local workflows first. Defer Connect sharing. External sharing needs separate distribution and trust rules.

### Engineering verification

M01 and M02 have no outstanding user migration or agent-capacity decision. The checks below belong to engineering. Escalate a tradeoff if it changes cost, permissions or user-visible behavior.

- Before M03/M04 verify instance identity, price sources and subscription telemetry. Verify observability never gates dispatch. Define the metered grant enforcement mechanism without inventing a subscription budget.
- Before M07/M08 establish which adapter versions prove native resume, steering, rollback and reset eligibility. Specify evidence for a safe same-route reconstruction.
- Before M09-D validate Boat.dev persistence, suspend/resume and billing receipts. Before M09-A validate headless daemon packaging. Implement the approved relay topology and select platform secure-store backends and device key rotation.
- Before M10–M13 validate provider cache signals, authorized summary implementations, diagnostic byte caps and hook isolation. Visual changes still require approval.
- Before M14–M16 validate signed trigger ingress, service principal management, schedule ownership and cron library. Validate performance targets on supported systems before declaring release thresholds.
