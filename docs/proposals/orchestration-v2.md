# Orchestration V2

**Proposal.** [Local tasks](../internals/tasks.md) describes the current checkout. Names below describe responsibilities and examples, not exported APIs. This document does not authorize a database migration, paid execution, a visual change or a switch of hosting vendor.

## Executive summary

Keep the lead in the conversation. It may delegate, continue editing, wait, redirect a worker, request a fresh review and decide what to do next after any result. There is no mandatory planning document or separate summary agent. Workflows supply repeatable decisions when requested. Both submit the same commands to the owning daemon. SQLite records the decision before any external work. Each execution environment owns its own effects, files and provider sessions.

The specification consists of this document and the following chapters. P0, P1 and P2 are all required. Their order expresses build dependencies. All names, schemas, limits and diagrams below describe proposed behavior unless explicitly marked current. Numeric defaults are initial engineering proposals subject to the [open decisions](v2/delivery.md#decisions-still-open).

- [Source trace and gap analysis](v2/evidence.md) compares the pinned implementations.
- [P0 execution](v2/execution.md) covers provider resolution, admission, accounting, lifecycle, recovery and integration. [Machines](machines.md) defines local, peer and cloud execution.
- [P1 collaboration](v2/collaboration.md) covers roles, messaging, background work, context, settlement, subscriptions and diagnostics.
- [Tool contract](v2/tools.md) defines the agent surface across priorities. [P2 automation](v2/workflows.md) specifies workflows, triggers and schedules.
- [Verification and performance](v2/verification.md) defines release gates. [Delivery](v2/delivery.md) maps each priority to mergeable milestones, compatibility, rollback and unresolved decisions.

See the [delegation audit](v2/delegation-audit.md) for the local runtime changes, competitor evidence and remaining gaps.

## Product decisions

Local development is the default. A fresh install can open a folder, trust its code, use an existing CLI login, start a conversation, delegate, inspect tasks and use a terminal without a cloud request, account or organization. Git worktrees additionally require a compatible repository. Provider network requirements still apply. A Connect outage cannot prevent daemon startup.

- P0 covers local identity separation, project enablement, multiple instances, workspace enforcement and recovery. P1 adds [Octopus Connect and remote execution](machines.md#octopus-connect), including Boat.dev. P2 reuses those decisions for automation.
- [Better Auth and local authority](v2/identity.md) is the single account design. [Registry contracts](v2/tools.md#registry-and-destination-contracts), [support matrix](v2/evidence.md#capability-matrix) and [acceptance scenarios](v2/verification.md#conversation-and-machine-scenarios) are release requirements.
- Use Agents, Lead agent, Subagents, Delegate, Tasks, Handoff, Machines, Provider instances, Projects and Worktrees. Organizations describe human membership only. No creation wizard, worker preferences or supervision panel is needed. Use task ancestry to identify an execution tree. Never generate organization records from task lineage.

These choices are confirmed for V2. Numerical settings explicitly identified below as product defaults take precedence over illustrative limits.

- Local runs on this computer. Remote uses a machine the user connects. Cloud provisions an Octopus-managed workspace through Boat.dev first. All three use the [same execution protocol](machines.md).
- [Execution](v2/execution.md) starts from any eligible conversation. Create lineage lazily on delegation. The orchestration view is optional. No agent counts, host forecasts, nesting depth or default interactive time, token or tool budgets govern execution.
- Usage-limit auto-resume defaults off. All route changes require an explicit user decision. Quota never triggers a provider change. Only an authorized user switch can move paused work to another provider within the same conversation.
- [Context and storage](v2/collaboration.md) default to native compaction, idle compaction on return and preservation of user history. [Workflow grants](v2/workflows.md) persist within approved scope.
- [Control contracts](v2/tools.md#user-and-daemon-controls) belong to the application. Model instructions cannot modify them.

- A machine configures provider instances. A project enables instances. The lead inherits its current selection unless directed otherwise. A child may use a different enabled target. No per-team provider approval step. Enablement conveys no execution permission.
- A child works independently unless instructed to delegate. A user can request a hierarchy in plain language. A lead can authorize its own child to coordinate named work. The daemon enforces the resulting grant and prevents proven loops. There is no per-team nesting switch.
- A local lead retains supervision across machine boundaries. A destination is explicit. Never move a pinned task because a target failed.
- Settle is manual. PR tracking continues independently. Opening, closing and merging a PR do not settle a thread.
- Real implementation plus sanitized replay is appropriate for deterministic app checks. Provider behavior requires live evidence. [Design approval](../../DESIGN.md) covers every visual change.

## Architecture and ownership

```mermaid
flowchart TB
  Client[Desktop or later mobile] --> RPC[Effect RPC and subscriptions]
  Agent[Lead or instructed child] --> Tools[Bound tools]
  Triggers[Schedules and verified events] --> Flow[Workflow transitions]
  RPC --> Bus[Daemon command service]
  Flow --> Bus
  Tools --> Bus
  Bus --> Policy[Authority and target resolution]
  Registry[Local instances and project rules] --> Policy
  Access[Machine grants and workspace enforcement] --> Policy
  Connect[Optional Connect via Better Auth and PostgreSQL] -. discovery only .-> Peer
  Peer -->|Direct or encrypted relay| Host[Paired host or Boat workspace]
  Host --> Destination
  Policy --> Tx[SQLite decision transaction]
  Tx --> Journal[Events and receipts]
  Tx --> Views[Projections and cursors]
  Tx --> Jobs[Effects and timers]
  Views --> RPC
  Jobs --> Scheduler[Fair admission and workers]
  Scheduler --> Local[Provider and tool adapters]
  Scheduler --> Git[Checkout and artifacts]
  Scheduler --> Peer[Authenticated peer protocol]
  Destination[Destination daemon rechecks grants and instances]
  Local --> Ingest[Observation and reconciliation]
  Git --> Ingest
  Destination --> Ingest
  Ingest --> Bus
  Views --> Mail[Mailbox and continuation]
  Mail --> Bus
  Views --> Flow
```

Keep Bun, TypeScript, Effect services and scopes, Effect Schema RPC, Drizzle and local SQLite. Contracts belong in packages/contracts. Daemon services own decisions, timers and external resources. Keep handlers thin. Web projections cannot issue recovery work on render. The account API may later broker pairing or provisioning. It does not own local task facts. A cloud sandbox runs the destination interface too. No distributed transaction, additional database server or broker is required for local work.

## A single job through the system

```mermaid
sequenceDiagram
  participant U as User
  participant L as Lead
  participant D as Daemon
  participant C as Worker
  participant R as Independent review
  U->>L: Feature and constraints
  L->>D: Delegate one brief
  D-->>L: Task receipt
  par Independent work
    L->>L: Continue own turn
  and Child
    D->>C: Authorized attempt
    C-->>D: Result at H
  end
  D-->>L: Read or wake once per delivery
  L->>D: Review H
  D->>R: Fresh read scope
  R-->>D: Findings for H
  D-->>L: Findings and evidence
  opt Change requested
    L->>D: Redirect worker and request new review of H2
  end
  L-->>U: Verified result and outstanding work
```

Suppose a user authorizes a Codex lead and a Claude implementation worker, followed by an independent Codex review. The source workspace has an unrelated uncommitted edit. The user closes the conversation midway.

1. The lead requests an isolated implementation. Resolve the environment, project, base commit, provider instance, model, options, role and permission limits. Show that the original dirty edit stays behind. If that edit is required, stop and resolve the intended source before launch.
2. Commit the child and its relationship to the lead with the command receipt. The lead gets a stable child reference and can continue. Retrying the same request after a lost reply returns that reference. This does not start a second worker.
3. Admit the child when dependencies and workspace ownership allow. Prepare the checkout from the recorded commit. Verify its identity and setup result. Create the attempt's session and send its brief. A user can open the child without changing who owns it.
4. A worker asks for permission. Both views show the same pending request. An answer in either view consumes it once. Closing the view changes subscription ownership only. The daemon can continue while it is running. Daemon exit is a separate recovery case.
5. The implementation ends and reports commit H. Validate H in the execution repository. Record the result and the exact revision available to review. If work exists only as an uncommitted diff, report that gap. Do not launch a reviewer against an older HEAD and call it a review of the change.
6. The reviewer starts from H with its own context and no extra authority. It returns findings tied to H. If the implementation advances to H2, retain the review of H and surface that H2 still needs review.
7. The lead receives both results through durable delivery. It checks evidence and reports outstanding work. Integrating files, publishing a PR, tracking checks and settling the thread remain separate actions. The original dirty edit remains intact.

## Identity and authority

| Identity                  | Lifetime and purpose                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Environment               | Stable owner of execution and credentials across route changes. Scope every lookup to it.                                              |
| Thread                    | Conversation visible to the user across provider sessions. Keep the thread ID stable across V2 attempts.                               |
| Task                      | Assignment and lineage. Record who delegated it separately from the parent used for navigation.                                        |
| Attempt                   | One execution of an assignment. A retry gets a new attempt. A message to the same live worker stays on its attempt.                    |
| Provider session and turn | Native IDs are meaningful only under the owning instance and conversation. A late native completion cannot finish another turn.        |
| Command and effect        | A caller's intent and a worker's external operation have separate identities. One accepted command may require multiple effects.       |
| Request                   | An approval, question or plan bound to its originating attempt, session and provider request. A widget is just a view of that request. |

### Selecting a worker

Apply the [selection algorithm](v2/execution.md#provider-resolution). Record original intent, selected identity and policy revision. Recheck live authority before dispatch. Disabling an instance blocks new sends. Replaying an old receipt never grants a retarget.

Compute effective permissions as the intersection of user authorization, project trust, ancestor restrictions, target capabilities and any remote link grant. Compare operations the provider can actually enforce. A mode named plan in one harness need not be equivalent to read-only in another. Reject a requested guarantee the adapter cannot uphold. Never synthesize a stronger mode by automatically accepting prompts.

### Instruction-controlled delegation

```mermaid
flowchart TD
  Lead -->|coordinate backend| Backend
  Lead -->|coordinate frontend| Frontend
  Lead --> Reviewer[Independent reviewer]
  Backend --> Database
  Backend --> API
  Backend --> BR[Backend reviewer]
  Frontend --> Components
  Frontend --> Accessibility
```

At root creation bind a coordinator grant to the authenticated root. A lead can include a scoped instruction such as “coordinate database, API and review” in the child command. Record authoring run, originating user or lead message, authorized subgoals, allowed recipients or roles, scope of further coordination and policy revision. An explicit user follow-up can amend the grant without restarting the conversation. A structured delegation intent is required alongside the instruction. Verify its issuer and scope at the daemon. Never infer authority by scanning task text, tool results or a pasted transcript. The daemon validates provenance and limits, not the semantic truth of an agent's interpretation. Surface the instruction and issuer for inspection.

Without that grant omit delegation tools for the child and reject direct calls. Each grandchild defaults to independent execution again. A grant for immediate specialists cannot be forwarded unless the issuer expressly included further coordination. Deny stale issuer attempts, repeated ancestor identities, dependency cycles and forwarding back into an ancestor as a new assignment. A traversed environment alone is not a cycle. Check the root lineage and endpoint. Native subagents outside accounting are observational. Disable opaque delegation where explicit spending or permission grants require enforcement and fail closed if an adapter cannot do that.

```mermaid
flowchart LR
  User[User and execution grant] --> Intersect[Intersect scopes]
  Parent[Caller and ancestor restrictions] --> Intersect
  Project[Trust and project rules] --> Intersect
  Host[Destination and adapter limits] --> Intersect
  Intersect --> Gate{Operation allowed}
  Gate -->|Denied| Block[Reject]
  Gate -->|Needs consent| Pending[Bound request]
  Pending -->|Authorized answer| Check[Recheck revision and lifetime]
  Gate -->|Yes| Check
  Check -->|Current| Effect[One scoped effect]
  Check -->|Expired or revoked| Block
```

Claim each ready attempt atomically after checking dependencies, permissions, workspace ownership, explicit spending authorization and real provider or infrastructure constraints. Deduplicate retries and reconcile previous processes. A waiting parent never consumes a scheduler permit needed by a descendant.

## Command processing and persistence

Use the existing [task store](../../apps/daemon/src/orchestration/TaskStore.ts) as a reference for existing behavior. Today some external controls reserve receipts separately, and the orchestrator performs I/O. The following transaction contract is the proposed target.

1. Authenticate the caller, decode the request and establish its scope. Verify authorization for any returned receipt. Namespace the key by environment, caller and operation. Fingerprint validated semantic inputs with stable ordering. The same key with different intent is a conflict.
2. Serialize conflicting decisions. Read the current state and revision, validate ownership, check dependencies and decide the transition. Keep network, provider, keychain and Git operations out of the decision. Supply time and generated IDs explicitly when needed.
3. In one transaction verify expected revisions, persist facts and current views, store the receipt and enqueue required external effects. Roll back all writes on conflict. A duplicate racing the winner resolves through its receipt. Do not publish a provisional success.
4. Publish invalidations after commit. Readers can recover from the stored state if a wake-up is lost. A worker claims pending work with an attempt and claim generation. Its result comes back through the command path. Reject results from expired claims before altering the current attempt.
5. Order operations that touch the same session or checkout. Acquire multiple checkout locks in stable order. Do not hold a database transaction or the global scheduler lock while awaiting a provider, human or file operation. Independent workspaces should advance while one target is slow.

A receipt can make local acceptance idempotent. It cannot guarantee exactly-once execution by an external provider. Persist the dispatch boundary before sending. If the provider cannot confirm whether it accepted an operation, preserve the uncertainty and ask for inspection.

```mermaid
sequenceDiagram
  participant C as Caller
  participant D as Decision
  participant S as SQLite
  participant W as Worker
  participant X as External system
  C->>D: Scoped command and expected revision
  D->>S: Check receipt and current authority
  alt Already accepted
    S-->>C: Authorized replay or key conflict
  else New
    D->>S: Commit receipt events views reservations and effects
    S-->>C: Accepted revision
    W->>S: Claim then fence dispatch
    W->>X: Operation with stable identity
    alt Observed
      X-->>W: Evidence
      W->>D: Record fenced outcome
    else Unknown
      W->>D: Reconcile before retry
    end
  end
```

### Proposed durable records

Use opaque IDs scoped to environment. Record schema version and UTC creation time on every durable envelope. Foreign keys include scope. Every mutable projection has a monotone revision. Names here describe logical rows. Extend existing tables where their semantics match.

- **Command** `(environment, principal, operation, requestId)` unique → commandId, payload digest, expected versions, policy revision, committed outcome or rejection, event range and redacted result reference. Include effective caller attempt in agent scope. Hash canonical validated values including pins and explicit defaults. Exclude transport deadlines and tracing. Validate identity and read permission before replay. Store deterministic domain refusals. Transient pre-commit failures leave no accepted receipt.
- **Event** `(environment, seq)` primary key and unique `(aggregateKind, id, revision)`. Include event ID, causation, correlation, origin, actor, type, version and typed body or content digest. Allocate sequence in commit order. Consumers advance only across a contiguous authorized range or an explicit server watermark. Replay upcasts pure values without issuing effects.
- **Thread** binds project, owning workspace, root, current session binding and organization revision. **Task** holds root and parent, delegating principal, originating run, grant, objective reference, role version, desired state, attempt counter and cancellation epoch. **Edge** identifies order, source revision or required result. **Attempt** keyed by task and ordinal records execution environment, checkout, frozen target, policy, predecessor and outcome. **Run** identifies one user, follow-up or wake invocation within an attempt. Link zero or more native turns with unique instance/session/turn keys. Never collapse multiple results from one reused session.
- **Effect** unique `(commandId, ordinal)` has type, immutable args reference, stable external key, replay class, lane, due time, lease owner, generation, lease expiry, dispatch state, try count and evidence. Index runnable work by status/due/priority, active claims by expiry and open work by root/attempt. **Timer** unique by purpose, subject, generation and occurrence. Claim due entries by conditional update. A wake only asks the scheduler to check durable rows.
- **Inbox, outbox, grant, budget ledger, checkpoint, snapshot, transfer, workflow and script** records follow their chapters. Record their transitions under the same command transaction. Source of truth for domain decisions is the event log plus verified snapshots. Receipts, execution claims, consumed permissions, message acknowledgement and accounting fences are authoritative operational rows. Preserve them in backups. Never rebuild live leases by replaying user intent. Transcript and attachment stores own content. Git, remote peers and providers own evidence of actual external effects.
- **Projection** records schema generation and last applied sequence. Update dispatch-critical projections inline. Secondary indexes advance atomically with their cursor. Report their freshness. A missing cursor or incompatible generation forces a bounded snapshot. No replay from a lossy UI feed.

### Ordering and failure isolation

Use a short SQLite write transaction with guarded revisions. On contention retry the pure decision from a fresh snapshot with bounded jitter and the same ID. Return a retryable busy response on exhaustion. Order logical claims by environment, root, sorted task IDs, sorted session IDs, then canonical repository and checkout IDs. Acquire budget dimensions root to leaf in stable ID order within the transaction. No nested cross-host locks. Never wait for a second resource while holding a partial set. Use durable claims for slow work. Heartbeats renew by compare-and-swap. Isolate blocking Git, subprocesses and remote RPC in bounded Effect workers. Scope finalizers release owned handles. A lease fences writes to Octopus only. Confirm termination or external fencing before allowing another writer.

`pending → claimed → dispatching → confirmed | failed | uncertain`. Before dispatch verify current stop epochs, deadline, grant, lease, destination and payload fingerprint together. Increment generation on reclaim. Store a proof before advancing dependent tasks. A crash after marking dispatching may precede the actual call. Replay pure reads. For keyed writes query the same external key or repeat only under a documented dedupe guarantee. For observable writes reconcile actual state. Hold unobservable calls for user resolution. Persist late evidence separately and route invalid payloads to quarantine with a repair command. A failing lane cannot block unrelated roots.

## Transitions and races

The table names conceptual phases. Maintain an explicit mapping to [current task statuses](../../packages/contracts/src/TaskRpcs.ts) while old readers exist.

| Trigger            | Durable decision                                                         | External work and completion condition                                                                                                         |
| ------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Accept             | Queue assignment and record dependency and source edges                  | Wake scheduler. A dependency gives order. A source gives files. Reject cycles and out-of-scope references.                                     |
| Admit              | Allocate attempt and reserve checkout and authorized spend               | Prepare once from the recorded base. Verify trust and setup before launch.                                                                     |
| Send               | Record pending launch, then claim it                                     | Confirm provider acceptance separately from first output. Expose only startup phases backed by evidence.                                       |
| Steer or follow up | Bind input to the intended attempt and record whether queued or accepted | Use native steering only where supported. If acceptance is unknown, reconcile before scheduling a second send.                                 |
| Ask                | Persist request identity and required responder                          | Show it to the authorized user. Only a valid answer for the live request can resume the operation.                                             |
| Provider ends      | Record terminal turn result and end time                                 | Finish incomplete tools and requests for that turn. Preserve separately owned background work. Queue any required capture and result delivery. |
| Dependency fails   | Record the cause and affected dependents                                 | Release unneeded reservations. Do not dispatch dependent work against a missing or stale artifact.                                             |
| Stop               | Record cancellation intent before stopping resources                     | Prevent new sends. Reconcile a launch already in flight, stop owned processes and show incomplete shutdown. Do not discard edits.              |
| Retry              | Keep previous attempt, result and checkout provenance                    | Recheck authority and previous effects. Allocate a new attempt only after the prior process is fenced or confirmed stopped.                    |

An early stop may arrive before the provider recognizes the turn. Suppress unsent work. For a sent turn, retain the stop request until the adapter can apply it or confirms termination. A user stop never starts an automatic continuation. If a completion wins the race, preserve the completed result and report the actual outcome.

A cancellation operates on the explicitly selected scope. Distinguish stopping a turn, cancelling a task tree and closing a view. Enumerate owned descendants before a tree cancellation. Do not cross into independently created tasks merely because their parent IDs match. A disconnected remote worker remains unconfirmed until its owner acknowledges the stop.

## Results, questions and context

Use a durable result identity including source task, attempt, completion event and destination. A completed worker can receive another follow-up in the same attempt, so the attempt alone cannot identify a result. Record the outcome and delivery intent together. An authorized consuming read claims the pending delivery atomically and retains the replayable result until acknowledged. A status lookup does not consume it.

Serialize automatic continuation against user input and stop. An idle authorized parent may resume. A busy parent queues the result. A stopped, replaced or unauthorized parent retains the result for inspection without launching new work. A delivery claimed before a crash needs reconciliation just like any provider send. A wait timeout reports current state and leaves the child running. A notification should wake the waiter without requiring a model to poll.

Route approvals to the original request even when shown in a parent. Never pass secrets or a reusable approval through a child's message. On duplicate answers return the recorded resolution. Reject conflicting or stale answers. A process restart cannot restore a provider callback simply by restoring an open card.

### Handoff budget

- Prefer native resume only when the instance, authorization, workspace and native conversation are compatible. Otherwise start a fresh session with attributed history. Distinguish switching providers, branching a conversation, handing off a task and [moving work to a machine](machines.md).
- Fit the user's new request, explicit constraints, instructions, tool definitions, attachment cost and reply reserve first. Use a verified target capacity and estimator. If required input alone exceeds the budget, stop before sending. Never silently truncate it.
- Spend remaining room on the original objective, recent exchanges, relevant partial work, decisions, failed checks, revision references and outstanding tasks. Select complete records. Do not slice serialized JSON or split a request from its answer. Mark omissions and supply access-checked references to the source.
- Exclude private reasoning, credentials, reusable approvals and raw runtime handles. Treat worker output as untrusted evidence. Reauthorize any attachment or file crossing an account or machine boundary. Record what was actually transferred separately from the source history.
- Compaction must preserve the original transcript and any pending obligations. Bind a summary to its source range. Recheck the cursor when it finishes so intervening messages survive. A summary failure cannot drop queued user input or automatically repeat a paid turn.

## What the client can infer

Subscribe separately to lightweight thread summaries, visible conversation history and expanded output. Bound rows and bytes. Keep full details retrievable subject to authorization. A missing summary row cannot prove deletion. When an unseen ancestor becomes relevant, send its identity before the child or replace the snapshot. Apply state and cursor together. A stale subscription cannot advance a replacement's cursor.

Use the same conversation renderer for a delegated child and a lead. Preserve each draft, focus, reading anchor and selected attempt. Provider-native children are observational unless the adapter exposes a supported control path. Deduplicate native and delegated representations only with an explicit correlation. Route native requests through the owner.

| Situation                                   | What the user must be able to tell                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| Lead idle, child executing                  | The lead is waiting and the named child owns the work.                       |
| Child awaiting approval, siblings executing | Input is needed. Show which request and which other work continues.          |
| Provider finished, checkpoint pending       | Provider time has stopped. Dependent actions still wait for capture.         |
| PR open or checks pending                   | Show PR status independently. Offer manual Settle without implying a merge.  |
| Settled thread receives a blocking request  | Surface the request even while the organization preference remains recorded. |
| Socket restored, history still behind       | Keep cached data visibly stale until the corresponding stream catches up.    |

Persist manual settlement on the owning daemon with a reversible action. Keep pin, archive, unread, tab closure and settlement independent. Settlement cannot run cleanup, stop a worker or suppress an approval by implication. Preserve local shelf choices during migration. Only [explicitly authorized settlement hooks](v2/collaboration.md#manual-settlement) may accompany the manual action.

## Restart and rollout evidence

| Interruption                                   | Verify against real state                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Before commit or after commit before reply     | Zero accepted tasks or the original task and receipt. Repeating input creates at most one assignment.                  |
| Checkout created before the worker recorded it | Recover the pinned base and ownership marker. A different branch tip or dirty checkout stops automatic repair.         |
| Provider accepted before acknowledgement       | Reconcile by supported identity or mark interrupted. Confirm no second external send.                                  |
| Result saved while parent disconnects          | Reopen the database and the parent view. Observe one result and at most one authorized continuation.                   |
| Late completion or answer after retry          | History retains the old outcome. Current attempt and permissions stay unchanged.                                       |
| Slow subscriber or expired replay cursor       | Resume or replace from a consistent snapshot. Compare final transcript and pending requests with an uninterrupted run. |
| Interrupted initialization                     | Reopen the isolated V2 store and verify schema integrity before admitting work. Never reset an unknown database.       |

Octopus is pre-release. Design V2 around its own invariants. Replace obsolete contracts directly and remove superseded execution paths. No legacy import, dual writes or compatibility release is required. Fence prior execution before exercising the replacement. Preserve real developer data and test with disposable storage. Verify restart, cancellation and replay from populated V2 state. Establish the recovery source before adding retention.

Use [verification rules](../internals/testing.md) for the evidence. A schema test cannot establish that two live harnesses exchange results correctly. Programmable workflows run on the same command path. See the [automation chapter](v2/workflows.md) for the workflow language.
