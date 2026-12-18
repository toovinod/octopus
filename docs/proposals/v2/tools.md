# Agent-facing V2 contract

These are proposed Effect Schema shapes. The [source audit](evidence.md) distinguishes the seven Octopus tools at the audited revision from T3's MCP surface. The local implementation now also exposes `provider_capabilities` for discovery. Publish one validated registry to Codex dynamic tools, Claude MCP and future transports. Reject unknown fields. Validate outputs too. Keep wire translation at the adapter. Same application command, authorization and receipt path for RPC, agents and workflow steps.

## Wire rules

The following aliases are schema notation. IDs are opaque, nonempty, type-branded strings up to 160 bytes. Times are UTC instants. Integers are nonnegative and bounded. Text is nonempty UTF-8 up to 16 KiB, short labels 256 bytes. Page large collections and use immutable, authorized manifests for large dependency sets. Transport sizing never limits fan-out or fan-in. Larger text, diffs and output use access-checked content references. A field ending in ? is optional. Alternatives are tagged unions. Require version 2. No executable text outside a named script definition.

```text
Scope = {environment:EnvId, project:ProjectId, thread:ThreadId}
Call<I> = {v:2, scope:Scope, trace?:TraceId, input:I}
Write<I> = Call<I> & {requestId:Id, expectedRevision:UInt}
Reply<O> = {ok:true, value:O, revision:UInt, cursor:Cursor, receipt?:CommandId}
         | {ok:false, error:ErrorCode, retry:Retry, currentRevision?:UInt,
            operation?:Id, retryAt?:Time, reason:Short, evidence?:Ref}
Retry = never | refresh | sameKey | inspect | afterAuthorization
Ref = {id:Id, digest:Digest, bytes:UInt, mediaType:Short}
TaskRef = {task:TaskId, attempt:AttemptId}
Source = {kind:git, repo:RepoId, commit:Oid, task?:TaskRef, checkpoint?:Id}
       | {kind:folder, root:Id, generation:UInt}
       | {kind:snapshot, manifest:Ref, base?:Oid, generation:UInt}
Target = {environment?:EnvId, project?:ProjectId, driver?:DriverId, providerInstanceId?:InstanceId,
          account?:AccountRef, billing?:subscription|apiKey, model?:ModelId,
          effort?:Short, options?:ValidatedOptionMap, pins?:TargetField[]}
PolicyRef = {id:Id, version:UInt, digest:Digest}
TargetField = environment | project | driver | providerInstanceId | account | billing | model | effort | options
ValidatedOptionMap = Record<Short,boolean|Short|FiniteNumber>
AuthState = ready | missing | expired | unknown
Health = ready | degraded | offline | cooling | unsupported
Outcome = succeeded | partial | failed | interrupted | cancelled
RequestState = pending | answered | rejected | expired | cancelled
GrantIntent = {instruction:MessageId, subgoals:Short[], roles?:RoleRef[], onward?:boolean}
RoleRef = {namespace:builtin|user|project, id:Id, version:UInt}
Limits = {limits:DimensionLimit[], deadline?:Time}
DimensionLimit = {dimension:authorizedSpend, unit:Unit, maximum:UInt}
Page = {after?:Cursor, limit?:UInt[1..100]}
PageOf<T> = {items:T[], next?:Cursor, watermark:Cursor}
View = {task:TaskId, attempt?:AttemptId, run?:RunId, parent?:TaskId, thread?:ThreadId,
        remote?:Scope, state:TaskState, phase?:RunState, pending:RequestId[],
        outstandingChildren:UInt, target?:Target, actual?:Target, result?:Id,
        next:wait|read|answer|inspect|done, reason?:Short}
Ticket = {task:TaskId, operation:Id, state:queued|held|accepted, attempt?:AttemptId}
Receipt = {message:MessageId, channel:Id, sequence:UInt, state:DeliveryState}
Result = {completion:Id, source:TaskRef, run:RunId, outcome:Outcome, summary:Text,
          evidence:Ref[], revision?:Source, omissions:UInt, delivery?:Receipt}
Question = {id:RequestId, owner:TaskRef, run:RunId, prompt:Text,
            answerSchema:RestrictedSchema, audience:ActorId[], expires:Time, state:RequestState}
Route = {environment:EnvId, project:ProjectId, online:boolean, synced:boolean,
         grant:Id, capabilities:Capability[], expires:Time}
CatalogEntry = {target:Target, available:boolean, auth:AuthState, health:Health,
                options:RestrictedSchema, capabilities:Capability[], context?:UInt,
                reasons:Short[], expires:Time}
WorkflowRef = {id:Id, version:UInt, digest:Digest}
FlowView = {run:FlowRunId, definition:WorkflowRef, state:FlowState,
            steps:PageOf<StepView>, pending:RequestId[], outputs:Ref[]}
StepView = {path:StepId, state:StepState, attempt:UInt, task?:TaskRef, evidence:Ref[]}
Stop = {operation:Id, state:requested|confirmed|alreadyFinished|unconfirmed, pending:UInt}
```

The adapter obtains the authenticated actor and bound scope independently of model arguments. It persists a mapping from the provider tool call ID within a run to the request ID and original expected revision before dispatch. A retransmission reuses both. A separate identical instruction gets its own key. Reject an unbound call or a key reused with changed scope, revision or content. Derive required pins from the stored instruction and grant even if the caller omits them. Validate option keys, types and ranges against the selected model catalog. A populated actual target identifies the observed environment, project, driver, instance, account reference, billing and model. Keep it absent until confirmed.

Lifecycle state values come from [execution](execution.md), [collaboration](collaboration.md) and [automation](workflows.md). A restricted schema permits bounded scalar, enum, array and closed object values with depth and size limits. Reject external references and arbitrary evaluation. Cursors bind caller scope, filter, projection generation and high-water sequence. Infer actor, agent, current attempt, user grant and environment link from authenticated context. Check the claimed scope against that binding. Discovery returns only accessible metadata. A grant ID is never a bearer token.

## Shared behavior inherited by every operation

- **R** uses Call. Read-current, permission checked, no consumption or command write. Repeating may see newer state. Abort stops only that read. Retry transport errors with bounded backoff. After restart read the projection or refresh an expired cursor. No provider turn for a read.
- **W** uses Write. Scope the idempotency key and digest as in the [decision transaction](../orchestration-v2.md#proposed-durable-records). For creation check the parent or project revision. For mutation check the target revision. A duplicate returns the stored outcome before testing a now-stale expected revision, subject to current read rights. Persist receipt, domain event, view and any effects atomically. Abort before commit rolls back. Dropping the client after commit leaves work supervised. Retry only the same key and input on transport loss. Reconcile dispatched effects on restart, never replay an uncertain external action. New intent requires a new key.
- **D** uses W plus a durable inbox/outbox delivery. A receiver acknowledges the message ID and sequence. Cancel unsent work by stop epoch. After send preserve the receipt and reconcile with the consumer. Reconnect resumes from durable acknowledgements.
- **S** uses W plus durable stop epoch and descendant work list. Duplicate stop joins the same disposition. A caller abort cannot reverse a stop. Restart processes stop before new work. Retry the same operation only for outstanding targets.
- Common typed errors: Invalid, UnsupportedVersion, Forbidden and NotFound → never (hide unauthorized existence). Stale, CursorExpired and CapabilitiesChanged → refresh, then resubmit changed intent under a new key. KeyConflict → never reuse that key. Busy and TransportLost → sameKey or safe reread. Uncertain → inspect. GrantExpired, Budget, PinConflict and ApprovalRequired → afterAuthorization. Cancelled and Deadline → no automatic retry. Other errors below require corrected input or state before a new command unless explicitly stated. Avoid exposing provider errors verbatim.

## User and daemon controls

These are proposed authenticated RPC shapes, excluded from agent tool discovery. Use the same versioned Write and Reply envelopes, revision checks, current authorization and scoped receipts. Read effective settings with Call and include their source and revision. Derive defaults from [execution](execution.md), [machines](../machines.md), [storage](collaboration.md) and [workflows](workflows.md). Missing deadline means no task deadline. RPC wait expiry only releases the waiter.

```text
ExecutionPolicy = {scope:user|project,
  spendGrants:Id[]}
RecoveryPreferences = {globalAutoResume:boolean, threadOverride:inherit|on|off}
RecoveryView = {source:TaskRef, failedRun:RunId, generation:UInt, original:Target,
  resetAt?:Time, snoozeUntil?:Time, due?:Time, eligible:boolean,
  state:held|armed|snoozed|claimed|disarmed|superseded|resumed, reason?:Short}
RecoveryAction = {source:TaskRef, generation:UInt, action:
  resumeAtReset | cancelAutoResume | resumeNow | snooze(until:Time) |
  switchProvider(target:Target, instruction?:MessageId, transferGrant?:Id)}
LinkIntent = {method:code|qr|ssh, fingerprint:Digest, challengeId:Id, expires:Time}
Machine = {id:EnvId, kind:local|remote|cloud, linkEpoch:UInt,
  routes:(https|tailscale|ssh)[], persistence:unknown|verified|unsupported,
  idleSuspendMinutes?:UInt, generation:UInt}
ContextPolicy = {driver:DriverId, mode:native|custom, thresholdPercent?:UInt,
  idle:onReturn|beforeCacheExpiry|disabled}
StoragePolicy = {usageDays:UInt, diagnosticDays:UInt, logBytes:UInt,
  unreferencedTempDays:UInt, autoDeleteWorktrees:boolean, autoDeleteCheckpoints:boolean}
WorkflowGrant = {id:Id, definition:WorkflowRef, project:ProjectId, environment:EnvId,
  principal:ActorId, mode:readOnly|approvalRequired|autoAcceptEdits|fullAccess|custom,
  capabilities:Capability[], sensitiveGrants:Id[], triggers:Id[], epoch:UInt, expires?:Time}
```

- `settings.update` accepts one tagged policy and returns its committed revision. Split global and thread preference writes by ownership. Reject unauthorized widening. Validate positive limits and thresholds below 100 percent. A spending grant never authorizes retargeting.
- `recovery.control(RecoveryAction) → RecoveryView` checks the thread owner and runs the generation transaction. A switch records a handoff operation receipt. Reject stale generations, ambiguous targets, missing consent and ineligible resumes. Read the receipt after disconnect. Cancel auto-resume cannot undo an accepted turn.
- `link.redeem(LinkIntent, proof) → Machine` verifies device proof over the private enrollment channel before issuing a scoped link. Persist only the receipt and protected key reference. Replay cannot create a second link. `link.revoke(id, epoch)` invalidates access. `cloud.suspend(id, generation)` requires quiescence proof and returns a lifecycle receipt. Reconcile unknown host operations before retry.
- `context.compact(thread, generation)` queues one preparation and returns its operation ID. Revocation discards unadopted output. `workflow.authorize(WorkflowGrant)` returns the pinned grant ID and epoch after user consent. Revocation increments epoch and fences pending admissions. Neither API accepts model-provided identity.

## Operations

Each entry gives the additional input fields, success value, required scope, persisted subject and exceptional retry/stop behavior. All inherit the classes above.

### Delegation and inspection

Expose these operations in every eligible conversation. Derive lineage and delivery from the authenticated caller. A team ID is never an input prerequisite. Persist the first relationship only when work is requested. The provider, instance, model, effort, environment, isolation and narrowed permissions can vary per child. Inherit unchanged selections by default. Resolve explicit alternatives against the destination project. A snapshot source identifies a verified manifest of approved dirty files as well as its base. Never interpret a missing grant as permission to bill or export.

Agent counts, depth, lifetime descendants and estimated resource utilization are absent from execution policy. Reject obsolete count fields under normal schema validation. Only provider-enforced quotas, actual failures and authorized spending constrain resources.

- **delegate_task · W** `{brief:Text, role?:RoleRef, target?:Target, isolation?:isolated|shared|snapshot, permissions?:Capability[], source?:Source, dependsOn?:TaskId[]|Ref, coordinate?:GrantIntent, limits?:Limits, template?:RoleRef} → Ticket`. Create one child under the bound active caller. Require delegate, target use, project trust, checkout and spend rights. Store task, parent, source, policy, authorized spend reservation if applicable and admission intent. Cycle, RepeatingDelegation, PermissionDenied, NoProvider, InvalidOptions or MissingRevision. Provider throttling queues affected requests only. Cancel with task_cancel. Recovery returns the same child. Use task_wait for blocking behavior.
- **task_status · R** `{task:TaskId, attempt?:AttemptId} → View`. Inspect one owned or shared attempt including attention and next action. AttemptMissing. No wake suppression.
- **task_list · R** `Page & {parent?:TaskId, root?:TaskId, states?:TaskState[]} → PageOf<View>`. Enumerate visible tasks in a stable snapshot. Require list scope per row. FilterMismatch requires a new page.
- **task_wait · R** `{task:TaskId, after?:Cursor, until:attention|terminal|treeIdle|output, timeoutMs:UInt[1..45000]} → {reason:matched|attention|timeout, task:View}`. Register then reread to avoid missed events. Require read. Release waiter on disconnect, timeout or cancellation. Recreate from cursor after restart. No durable waiter or consumption for this read. For a consuming wait use **task_wait · D** `{task:TaskId, attempt:AttemptId, until:terminal, consume:true, timeoutMs:UInt[1..45000]} → {reason:matched, result:Result}|{reason:attention|timeout, task:View}`. Require delivery ownership. Atomically register and inspect outstanding completions. Share the task_result claim and acknowledgement path. DeliveryClaimed returns the existing disposition. Expire an unmatched reservation on disconnect or restart. Retain any already claimed response for same-key retrieval. Timeout never stops a task.
- **task_result · R or D** `{source:TaskRef, completion:Id, consume?:false} → Result` reads evidence. `{source:TaskRef, completion:Id, consume:true} → Result` requires delivery-owner rights and Write. Claim that exact completion for the response, persist replayable delivery and require acknowledgement. ResultPending waits for an event. DeliveryClaimed returns the existing disposition. A lost acknowledgement uses the original key.
- **request_review · W** `{source:Source, criteria:Text, checks:Ref[], target?:Target, role?:RoleRef} → Ticket & {review:Id}`. A constrained delegate command. Require delegate and source-read rights. Persist independent reviewer, pinned commit and check identities. Reject SelfReview, DirtySource and StaleReview. A new head needs a fresh review. Cancel through the review task. Restart checks the binding before honoring findings.

### Control and communication

- **task_message · D** `{to:TaskRef, kind:note|progress|partial|finding|review|ack, body:Text, correlation:Id, refs?:Ref[], replyTo?:MessageId} → Receipt`. Require a channel allowing that kind. Persist envelope and delivery. Acknowledgements reference a prior message and do not generate more acknowledgements. ChannelClosed, Gap, QueueFull. Resume after channel credit. A note cannot answer an approval.
- **task_question · D** `{to:TaskRef, kind:question|clarify|blocker, prompt:Text, schema:RestrictedSchema, expires:Time} → Question`. Require request grant. Persist open question and affected wait. InvalidAudience or Expired. Stop expires the wait. Restart reissues the notice with the same ID while valid.
- **task_respond · D** `{request:RequestId, recipient:TaskRef, answer:ValidatedValue, requestRevision:UInt} → {request:RequestId, disposition:answered|alreadyAnswered, delivery:Receipt}`. Require named responder and factual scope. Only a separately authenticated human approval channel can resolve privileged requests. AnswerConflict, Expired or CallbackLost. Preserve prior decision and refuse stale delivery.
- **task_redirect · D** `{destination:TaskRef, run:RunId, instruction:Text, mode:steer|nextRun, source?:Source, coordinate?:GrantIntent} → Receipt`. Require supervisor authority. Record revision and steer receipt or queued follow-up. NoSteering, QuestionPending or StaleRun. Never convert an uncertain steer into an extra turn. An explicit nextRun can reopen a completed assignment with compatible binding.
- **task_cancel · S** `{target:TaskRef|{task:TaskId,queued:true}, scope:turn|tool|task|subtree|tree, run?:RunId, tool?:Id, reason:Short} → Stop`. Require control of the selected scope. Turn and tool require run, tool also requires tool ID. ForeignDescendant, NotCancellable. Mark unconfirmed for disconnected execution. Retain evidence after terminal races.
- **task_retry · W** `{source:TaskRef, reason:Short, target?:Target, resolution?:Id} → Ticket`. Require retry, workspace and spend authority. Changed targets require a matching explicit user decision. Persist replacement attempt intent after a failed or interrupted attempt. An explicitly authorized rerun of cancelled work gets a new linked task. PreviousLive or UnresolvedEffect blocks. Revalidate before startup, cancel the replacement separately.
- **task_resume · W** `{source:TaskRef, pauseGeneration:UInt, resolution?:Id} → Ticket`. Resume an eligible pause or reconcile a supported retained session. Require control and original grant. Consume one pause generation and invalidate its timer. NotPaused, StillLimited with retryAt, or LostRuntime. No implicit replay or cancelled resurrection.
- **task_handoff · W** `{source:TaskRef, target:Target, objective:Text, include:Ref[], revision:Source, mode:continue|branch} → Ticket & {transfer:Id}`. Require source read, scoped destination materialization, transfer and applicable spend rights. Changing the route of existing work requires an explicit user decision. Persist manifest and delivery fence. Continue requires stopped or safely fenced source. Branch creates a separate task. ContextOverflow, DirtySource or TransferDenied. Abort leaves the source intact. Resume verified chunks and reconcile cutover before reissuing.

### Discovery and automation

- **agent_capabilities · R** `{task?:TaskId} → {tools:Short[], roles:RoleRef[], canDelegate:boolean, remaining:Limits, modes:Short[]}`. Read effective actor limits and available operations. StaleActor requires rebinding. No secrets or authority by discovery.
- **provider_capabilities · R** `Page & {environment:EnvId, project:ProjectId, driver?:DriverId, modelQuery?:Short} → PageOf<CatalogEntry>`. Require target discovery. Return scoped cached health and model-specific constraints. CatalogStale schedules a coalesced refresh. No paid probe. Offline returns age or typed absence.
- **environment_list · R** `Page & {capability?:Short} → PageOf<Route>`. List authorized local and linked destinations. LinkRevoked invalidates prior selection. Cannot pair or allocate.
- **workflow_run · W** `{definition:WorkflowRef, inputs:ValidatedValue, limits?:Limits} → FlowView`. Require invoke grant and pinned trusted definition. Persist run and initial ready steps. UnknownVersion, InvalidInputs or TriggerDenied. Resume through the step journal. Cancel with workflow_cancel.
- **workflow_status · R** `Page & {run:FlowRunId} → FlowView`. Require run read, filter output references. HistoryPruned returns retained outcome metadata without re-execution.
- **workflow_cancel · S** `{run:FlowRunId, reason:Short} → Stop`. Require workflow control. Stop owned tasks and timers. SharedExternalWork remains visible and outside cascade. Independent schedules remain enabled.
- **workflow_control · W** `{run:FlowRunId, action:pause|resume|retryStep, step?:StepId, resolution?:Id} → FlowView`. Require control. Persist pause generation, resume signal or authorized failed step attempt. InvalidState, UnknownStep or UnresolvedEffect. Pause prevents admission at safe boundaries. Recover pending signals before dispatch.
- **schedule_task · W** `{definition:ScheduleSpec, replace?:ScheduleId} → {id:ScheduleId, version:UInt, next?:Time}`. Require schedule and unattended grants. Save validated occurrence policy and next due cursor only. BadZone, InvalidCron, UnboundedCatchup or OverlapDenied. Restart recomputes due slots. No immediate execution of the submitted prompt.
- **schedule_control · W** `{schedule:ScheduleId, action:suspend|resume|delete} → {version:UInt, state:enabled|suspended|deleted}`. Require schedule owner. Fence pending occurrences by generation. AlreadyDeleted returns tombstone. Running work has independent stop commands.
- **schedule_list · R** `Page & {schedule?:ScheduleId} → PageOf<{id:ScheduleId, version:UInt, state:Short, next?:Time, lastRun?:Id}>`. Require schedule visibility. Include history references only when readable. ExpiredHistory requires refreshing the retained range.

Keep the common tool catalog small. Discover optional schemas on demand. Thread browsing, human trust changes, secret input, settlement, publishing and machine pairing remain separate authorized operations. Agent visibility does not imply access to those actions. Native subagents use supported native controls only.

## Registry and destination contracts

Desktop administration uses the same receipt semantics with a narrower scope. Account and machine commands do not require a thread. Agent discovery returns filtered projections only. Never accept a credential, trusted actor or effective grant in model arguments.

```text
AdminScope = {kind:account} | {kind:machine, environment:EnvId}
           | {kind:project, environment:EnvId, project:ProjectId}
AdminWrite<T> = {v:2, scope:AdminScope, requestId:Id, expectedRevision:UInt, input:T}
InstanceConfig = {providerInstanceId:InstanceId, environment:EnvId, driver:DriverId,
  displayName:Short, mechanism:native|managedProfile|apiKey, account:AccountRef,
  billing:subscription|apiKey, active:boolean, defaultEnabled:boolean,
  configRev:UInt, authEpoch:UInt, profileRef:Id, credentialRef?:Id}
ProjectRule = {project:ProjectId, providerInstanceId:InstanceId,
  enabled:inherit|enable|disable, preferred?:Target, revision:UInt}
Support = yes | no | unknown
WorkspaceCaps = {enforcedReadOnly:Support, writes:Support, shell:Support,
  network:Support, sandbox:Support, isolation:Support, snapshot:Support}
Probe = {providerInstanceId:InstanceId, configRev:UInt, authEpoch:UInt,
  auth:AuthState, health:Health, usage:available|limited|unknown, resetAt?:Time,
  models:{model:ModelId, efforts:Short[], options:RestrictedSchema}[],
  workspace:WorkspaceCaps, capabilities:Capability[], nativeSessionVersion?:Short,
  evidence:Id, observedAt:Time, expires:Time}
WorkspaceProof = {source:Source, strategy:shared|isolated|snapshot, evidence:Id,
  enforced:WorkspaceCaps, owner:TaskRef, generation:UInt, digest?:Digest}
Binding = {environment:EnvId, project:ProjectId, providerInstanceId:InstanceId,
  driver:DriverId, account:AccountRef, billing:subscription|apiKey, model:ModelId,
  effort?:Short, options:ValidatedOptionMap, effective:Capability[], configRev:UInt,
  authEpoch:UInt, policyRev:UInt, evidence:Id, generation:UInt}
Machine = {environment:EnvId, kind:local|peer|cloud, keyFingerprint:Digest,
  protocol:UInt, capabilities:Capability[], revision:UInt, seenAt:Time}
MachineGrant = {id:Id, subject:Id, environment:EnvId, projects:ProjectId[],
  operations:Capability[], expires?:Time, epoch:UInt, revoked:boolean}
Launch = {operation:Id, source:EnvId, task:TaskRef, binding:Binding,
  workspace:Source, isolation:shared|isolated|snapshot, grant:Id, epoch:UInt, manifest?:Ref, stopEpoch:UInt}
LaunchReceipt = {operation:Id, digest:Digest, state:held|accepted|rejected|stopped,
  destination:EnvId, run?:RunId, cursor:Cursor}
```

- **Local storage.** Key instances by environment and immutable ID. Unique project rule per instance and project, one preferred target per project enforced in the same transaction. Store probes separately by profile revision, workspace and adapter version. Keep profile and credential handles private to the destination. Bind each attempt to an immutable resolved record. Compare both auth epoch and native compatibility before resumption. Unknown enforcement fails closed.
- **Settings RPC.** `instances.list(Page) → PageOf<CatalogEntry>`, `instances.configure(id?, driver, displayName, mechanism, billing, active, defaultEnabled) → InstanceId`, `instances.authenticate(id) → operationId`, `instances.refresh(id) → operationId` and `project.providers.update(ProjectRule) → revision` require read, machine administration or project administration respectively. Allocate profile references server-side. Finish authentication via a private adapter channel. Pending profiles are unavailable. Owner-selected `thread.select(Target) → Binding` applies before first send. Active changes use recovery.control only. Return Reply with revision conflict, disabled, ambiguous account, incompatible model, unsupported capability or authorization failure before provider launch. Refresh and resubmit changed intent with a new key.
- **Connect.** Account API device list and revoke operate on the caller's Better Auth sessions. `machines.pair(challengeId, keyFingerprint) → Machine` consumes the verified challenge once. `machines.authorize(MachineGrant) → revision` and `machines.revoke(id, epoch) → revision` require destination owner authority. Persist revocation tombstones. `launch(Launch) → LaunchReceipt` and `inspect(operation) → LaunchReceipt` require linked origin and appropriate scope. Recompute binding on destination and reject drift. Deduplicate by origin and operation, reject digest mismatch. Cache no bearer proof in a receipt. Cancel via the same operation and a newer stop epoch even if launch acknowledgment is missing.
