# P0 execution and reliability

All operations use the [command and effect protocol](../orchestration-v2.md#command-processing-and-persistence). P0 includes enough structured handoff, receipt, authority and notification support to recover safely. P1 enriches those primitives.

## Provider resolution

A driver implements an Effect service for probe, listModels, validateSelection, estimate, open, send, stream, inspect, answer, interrupt and close. Advertise optional resume, steer, compact, rollback, background work, remote tools and native child control only when supported by that instance and workspace. A capability has supported, unsupported or unknown state, constraints and evidence revision. Drivers translate protocol errors at entry and preserve native request identity locally. A missing capability never becomes an emulated approval.

```text
Instance = (environmentId, providerInstanceId, driverId, accountRef, authEpoch, billingMode,
            executableOrEndpointRef, continuationIdentity, enabled, configRev)
Catalog = (providerInstanceId, projectId, cwdDigest, observedAt, expiresAt, version,
           installed, authState, health, cooldowns[], models[], capabilities[])
Model = (id, contextWindow?, outputLimit?, modalities[], optionSchema,
         effortValues[], capabilityOverrides, pricingRef?)
Resolved target (Binding) = (environmentId, projectId, providerInstanceId, driverId, accountRef, billingMode,
          modelId, effort?, validatedOptions, catalogRev, runtimePolicyHash)
```

1. Enumerate configured machine instances plus installed driver discoveries. Assign stable IDs independent of display name. Scope credential lookup by instance, account and billing mode. Never export keys. Auth reports ready, expired, missing or unknown. A changed account invalidates continuation and prior approval bindings. Subscription and API key are separate routes even for the same driver.
2. Probe asynchronously with deadlines and per-instance concurrency. Cache by instance revision, auth epoch and checkout trust. Coalesce simultaneous refreshes. Invalidate on login, model refresh, config or workspace change and typed failures. Last-known catalog may inform discovery with staleness shown. Require fresh evidence for paid or privileged dispatch. Health includes degraded, offline, cooling, ready and unsupported. Repeated failures open a scoped circuit with a single limited probe at expiry.
3. Resolve on the execution machine. Intersect installed and enabled instances with the destination project's enabled IDs, project trust, caller authority, allowed billing, role constraints and required capabilities. A list operation may return disabled reasons without exposing another account. Project enablement cannot bypass machine restrictions. Separate workspace read, edit, command, network, publish, secret use, delegate, spend and remote grants.
4. Resolve explicit target fields and prior pins first. A child or continued thread with no alternative inherits the exact environment, instance, account, billing mode, model, effort and compatible options. A project preference preselects a new unbound conversation only. Roles can suggest a target, never displace an inherited pin. For an explicit driver change use the uniquely matching enabled instance or ask which account to use. Show a changed model or option set for confirmation before dispatch. A remote request needs an explicit destination instance or an approved mapping to a unique destination account. Equal labels or a matching driver are insufficient. No implicit substitution on disabled, unhealthy or missing bindings.
5. Validate model-specific options against the catalog, including combinations, image requirements, structured tools, context and enforceable permissions. Record requested, resolved and reported actual selection separately. Recheck before startup and each additional send. On an unexpected provider substitution stop further dispatch, disclose the mismatch and reconcile actual spend.
6. Example: Claude backend, Codex frontend, Gemini reviewer resolve independently. An unavailable Gemini adapter leaves review blocked. It cannot silently become a Codex review. Current drivers cover Codex and Claude Code. Gemini, OpenCode, Cursor, Antigravity, Factory Droid and future adapters each need conformance evidence. No driver-name branch belongs in the scheduler.

## Persistent registry and selection

The environment daemon owns the [registry records](tools.md#registry-and-destination-contracts) in local SQLite. Global means machine-wide. Project choices survive restart and are keyed by the destination project ID. Never load enablement or secrets from an untrusted checkout. Machine policy can disable an entire adapter or instance. Global default availability and project override are separate. Compute effective enablement as installed AND machine-allowed AND instance-active AND (project override if present, otherwise global default). Administrative allowlists only narrow this set. Discovery reports disabled reasons separately from missing credentials. A discovery probe never purchases a turn or modifies native login.

1. Settings → Providers enumerates detected adapters, adds or renames instances, selects authentication context, verifies sign-in and enables or disables globally. An existing CLI login can be used in place without importing secrets. A managed profile starts empty. Never run logout or an account switch on the user's global profile. Settings → Project → Providers edits inherit, enable, disable and the preferred new-thread selection. The composer shows machine, account alias, model, effort and billing before send. Disable unavailable choices with the specific cause. A child inspector shows requested and actual bindings. These are design requirements awaiting visual approval.
2. Validate each change against the current revision. Stage any credential in the execution host's secure store, transactionally write the opaque reference and policy revision, invalidate old probes and enqueue refresh. Clean orphaned staging handles after a crash. Replacement credentials rotate auth epoch. An account or billing change creates a distinct instance. Disable before retirement, keep tombstones for historical IDs and refuse stale queued dispatch. Do not terminate an accepted turn merely for a preference change. Revocation fences new effects and initiates authorized interruption.
3. Each attempt binds the selected profile, workspace strategy, grant and catalog revisions. Validate again on the destination at claim and send. Acquire a profile-specific process context with an allowlisted environment, private config and data roots, scoped IPC and isolated credential backend. Avoid process-global environment mutation. Suppress inherited API keys on subscription routes. Serialize refresh by credential identity. Redact adapter errors before persistence. Two instances bound to one underlying account share the real quota bucket.
4. Profile isolation is a verified capability per driver version, OS and authentication backend. If two independent credentials cannot coexist, offer a separately authorized OS identity, sandbox or machine. Otherwise return ProfileConflict before starting either conflicting binding. A shared login lock must never justify swapping global credentials. If actual account identity cannot be established, hold a pinned launch. List unsupported combinations honestly. See [driver evidence](evidence.md#provider-profile-investigation).
5. Reattach only on matching environment, driver compatibility version, instance, account, billing, auth continuity, workspace and native resume support. Never expose the raw native handle across machines. On mismatch keep the task paused and offer explicit reconstruction. A resumed account must be reverified after credential refresh.

## Workspace selection

Resolve the requested operation before preparing files. Ask the destination to attest effective filesystem, shell, network, sandbox, snapshot and Git capabilities per [contract](tools.md#registry-and-destination-contracts). Compose host and driver restrictions, deny unknown required capabilities and recheck after setup or adapter change.

| Requirement                                                                         | Chosen strategy                                                     | Refusal or alternative                                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Explore, inspect docs, analyze architecture, debug without writes or observe a diff | Shared live read with verified native or host enforcement           | Offer a protected snapshot if live visibility cannot be guaranteed                                   |
| Review a fixed state including dirty files                                          | Immutable explicit snapshot or pinned clean revision                | Missing files or changed digest invalidates the verdict                                              |
| Implement independently, experiment, resolve conflicts or create history            | Separate worktree at recorded source                                | A plain folder can use an authorized private writable copy if no Git semantics are required          |
| Plain folder, including a machine without Git                                       | Track a canonical folder identity and direct filesystem observation | Never initialize Git implicitly. Return RequiresGit for branch, commit, merge or worktree operations |

Host enforcement must protect the complete process tree, including shell, plugins and tools. Mount the source read-only, isolate scratch and credentials, prevent writable aliases and privileged host sockets, filter network separately and disable repository hooks unless trusted and explicitly permitted. Copying a directory while leaving the original host path writable does not protect it. Unknown enforcement fails closed. A provider planning mode is never proof of confinement.

For live inspection use a shared reader on the actual parent checkout when authorized and enforceable. Multiple readers may observe uncommitted edits. Label results as observations of a changing checkout. An independent verdict needs a stable revision or snapshot. If the adapter cannot enforce read-only access, resolve a safe isolated source or explain the unsupported request. Prevent mode escalation and do not run setup again for a shared reader.

For a snapshot, record the base OID and staged and unstaged changes where Git exists, selected untracked or plain-folder files, executable bits, symlink policy, exclusions and digests. Require explicit scope for dirty material. Reject path escapes, secrets and unsupported content. Verify the source did not change during capture and the destination matches before launch. Keep the original index and workspace untouched. Default independent writers to separate checkouts. Authorized shared writers require exclusive ownership of conflicting paths or the checkout, with release on confirmed stop. Never quietly replace requested dirty content with committed HEAD.

## Admission and resource ledger

Rotate ready work across projects and roots with age promotion. Wake on dependency, provider, control and link changes. Prioritize cancellation and reconciliation. Apply backpressure to short operations and bounded event buffers only. Never hold a queue permit for the lifetime of an agent.

Interactive work has no default wall deadline, active-run timeout, mandatory token budget or fixed tool-call allowance. Continue until completion, user stop, a genuine limit or authorized deadline. Track usage even without a cap. Subscription routes enforce real provider windows without requiring dollar estimates. Independently authorize unattended metered API and cloud costs, including storage and idle time. Bind each spend grant to payer, billing mode, resource, amount or approved account policy, currency and scope. A subscription inside a paid machine still requires cloud authorization. Do not admit unbounded unattended charges.

Observe CPU, memory, disk and backlog for diagnostics only. Missing telemetry and forecasts cannot delay dispatch. Surface actual failures such as ENOSPC or process creation failure, reconcile partial starts and allow safe retry.

Admit independent assignments without counting active or historical workers or depth. Check lineage for cycles and demonstrable repeated delegation. Distinct assignments with similar text are valid.

- **Ledger.** One account per project, workflow run, root task, task and constrained provider bucket, dimension and window. Store optional authorized spend limit, warning threshold, unit, reserved, consumed, uncertain, observedAt, quality and version. Use integer token counts, bytes, milliseconds and currency micros with currency and price version. Record unique movements by reservation, source event, dimension and action. Distinguish input, cached subset, output, billable cache reads/writes, external tool charges and provider-reported quota windows. Apply deltas to cumulative counters once per native turn, reconcile corrections with compensating movements. Keep provider-measured, estimated and unavailable data distinct. Never add cached input twice or equate unpriced subscription usage to zero.
- **Reserve.** Reserve only explicitly authorized monetary exposure across applicable ancestors and paid accounts. No worker permit is reserved. Check consumed + uncertain + outstanding reservations + requested against each hard limit. Charge only incremental differences on hierarchical transfers. A remote escrow is already reserved at home. A destination spends from it. No parallel branches may each claim the entire remaining balance.
- **Bound.** For configured caps estimate prompt plus tool/context overhead and reserve enforceable maximum output at a conservative rate. Require an enforceable bound for hard caps. Unknown metering without a safe maximum blocks capped execution, including opaque native delegation. Offer a measured alternative or explicit policy change. Warn once at 80% by default. Stop new work on hard exhaustion, request a scoped increase and keep cancellation available. Honor incurred overages. A new authorized grant increments budget version without erasing history.
- **Release.** Reconcile actual usage and outstanding authorized charges on termination. Never reserve agent slots.
- **Host resources.** Sample owned process trees and workspace bytes asynchronously. Surface uncertainty without blocking work.

## Task, attempt and run

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Blocked: dependency or policy
  Blocked --> Queued: satisfied
  Queued --> Preparing: reserve and allocate attempt
  Preparing --> Starting: checkout verified
  Starting --> Running: provider accepted
  Running --> Waiting: question or background wait
  Waiting --> Running: valid answer
  Running --> Capturing: outcome received
  Capturing --> Completed: required evidence durable
  Running --> Paused: recoverable limit
  Paused --> Queued: replacement authorized
  Paused --> Running: confirmed live resume
  Starting --> Uncertain: missing receipt
  Running --> Uncertain: lost owner
  Uncertain --> Running: same execution found
  Uncertain --> Interrupted: confirmed gone
  Preparing --> Failed: setup failed
  Running --> Failed: terminal failure
  Failed --> Queued: explicit new attempt
  Interrupted --> Queued: authorized retry
  Running --> Cancelling: stop
  Cancelling --> Cancelled: resources confirmed
  Completed --> Queued: explicit follow-up
  Cancelled --> [*]
```

The diagram shows task phases for representative paths. Cancellation applies from every nonterminal phase. Queued unclaimed work can cancel immediately. A paused task retains its reason, due time and previous outcome. A task completion covers one assignment revision and result. An explicit follow-up on the same healthy session opens a new run under the same attempt. A changed target, incompatible session or retry seals that attempt and allocates a new one. Never mutate past outcomes. A cancelled task is terminal. An explicitly authorized rerun creates a linked replacement task with fresh identities.

Attempt states are reserved → preparing → starting → active → suspended or closing → closed, with a reconciliation hold possible at any external boundary. Only one write-capable attempt per task. A run moves from queued to sending, accepted, executing, waiting, finalizing and succeeded, failed, interrupted or cancelled. Acceptance can be proved by a correlated event before the RPC reply. A turn can finish while the lead task waits for descendants. Final root success requires required descendants, verification, questions, captures and delivery obligations resolved or explicitly waived by an authorized actor. Report a partial outcome if optional work failed. A parent cannot certify its own independent review.

## Limit recovery and explicit switching

```mermaid
flowchart TD
  Failure --> Classify[Normalize failure and acceptance]
  Classify -->|Unknown send| Inspect[Reconcile original operation]
  Classify -->|Quota confirmed| Pause[Pause affected route and notify]
  Pause --> Consent{Resume authorized and reset known}
  Consent -->|No| Hold
  Consent -->|Yes| Timer[Persist recovery generation and due time]
  Timer --> Due[Claim due row after restart or timer]
  Due --> Check{Current grant and route ready}
  Check -->|Stopped| Tombstone
  Check -->|Not ready| Hold[Wait for reset or user]
  Check -->|Allowed| Resume[Resume safely with same task]
  Resume --> Deliver[Deliver to original parent]
```

Persist `Failure(class, scope, acceptance, providerCode, resetAt?, retryAfter?, observedAt, evidenceRef, safeToContinue)`. Acceptance is no, yes or unknown. Prefer typed responses and verified provider telemetry with matching instance, account, model and quota bucket. Ambiguous text becomes unknown. A quota failure is a failed run, even with partial text or an exit code of zero. Save partial output, checkout evidence, committed tool receipts and pending questions before proposing continuation. Emit separate lead and user notices. Unaffected instances and siblings keep running.

**Quota controls.** Fail the affected run as usage-limited, stop its owned work safely and pause the logical task. Preserve thread, task, worktree, progress, checkpoint and compatible provider session. Notify the lead and user with the reported reset time and zone or explicitly unknown. Keep dependents blocked and independent siblings eligible. A reset is never a success result.

Resolve thread override (inherit, on, off) over global auto-resume (off by default). A one-shot choice applies to the current failure only. Disabling automation invalidates inherited pending timers. Recheck effective policy before dispatch. Persist the pause even when disarmed.

- **Resume at reset** authorizes one continuation at a verified reset. If unknown, wait for authoritative metadata. No guessed paid probes.
- **Cancel auto-resume** disarms this failure even across restart or settings refresh. Keep manual recovery available.
- **Resume now** requires confirmed eligibility and wins the same atomic claim as the timer. Reject early requests with the current reason.
- **Snooze** defers reminders and any authorized wake until the chosen time, never earlier than reset. It grants no new authority.
- **Switch provider** is a user command. Parse explicit switch requests from authenticated composer input before sending to a harness, including while the original provider is blocked. Resolve named targets through project discovery. Ask on ambiguity or missing transfer/spending consent. Treat quoted text, tool output and agent messages as data. Never infer permission from a provider suggestion.

On accepted switch, atomically increment target and recovery generations, tombstone the old timer and enqueue a handoff under the same thread and task. Recheck both generations at dispatch. If a prior send already crossed the boundary, reconcile and fence it before proceeding. Create a new attempt with authorized context and the same verified workspace. Preserve history and lead delivery. A failed switch leaves the task paused with no resurrected timer. A remote owner must confirm the fence before another writer starts.

Automatic quota recovery uses only the original environment, instance, account, billing mode, model and compatible options. Prefer safe native continuation. If reconstruction on that route is unauthorized or acceptance uncertain, hold for inspection. Never switch routes automatically.

**Durable timer.** One active recovery per task, failed run and policy generation. Record failure ID, route, pause reason, window identity, due UTC, remaining attempts, elapsed deadline, stop epoch and original instance binding. Policy specifies manual or automatic continuation, allowed classes, maximum attempts, cooldown and authorized alternatives. Default to manual paid continuation unless authorized. Compute the latest of valid reset, Retry-After seconds or HTTP date, known bucket cooldown and jittered exponential delay. Use server clock offset when trusted. Reject invalid past reset loops. Proposed transient default is full jitter up to min(60 s, 2 s × 2^retry), one-second minimum, five automatic tries, bounded by remaining deadline. A long quota reset is never shortened to the transient cap.

On wake claim conditionally. Verify task head, grant, stop epoch, policy, expiry, account and available quota. Probe once per shared bucket, spread wake-ups and persist the next decision. A manual retry races through the same claim. Allow cancellation of recovery without deleting failure history. Changing policy supersedes old generations. On reboot scan overdue rows once, never replay each missed tick. If a reset exceeds deadline request a new deadline. Example: a Claude weekly reset preserves work until Tuesday. With a sufficient deadline and prior consent, revalidate Tuesday, reconstruct only unfinished obligations and deliver to the original lead. Otherwise offer manual switching, extension or continued pause.

| Observation                                                          | Decision and recovery evidence                                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rate limit or temporary outage                                       | Cool scoped account/model, back off and retry only known rejected requests. Query a possibly accepted turn first.                                      |
| Daily, weekly or subscription exhaustion                             | Park until verified reset. If missing, query read-only quota telemetry at bounded intervals or wait for user. Never infer reset from model prose.      |
| Context or output exhausted                                          | Distinguish window overflow, per-turn output cap and project budget. Compact, issue an authorized bounded continuation or request budget respectively. |
| Authentication expired or permissions revoked                        | Block account and request sign-in or renewed grant. Recheck account identity. Never switch billing as an auth fix.                                     |
| Network loss or process death                                        | Reattach by native identity where supported. Reconcile transcript, tool receipts and dirty files. Hold unknown effects.                                |
| Invalid request, unsupported model or repeated deterministic failure | Stop automatic retries. Require correction, explicit retarget or refusal.                                                                              |
| Disk full or corrupt projection                                      | Stop new writes and external dispatch. Preserve evidence, recover storage, verify snapshot and journal before resuming.                                |

```mermaid
flowchart LR
  Pause -->|No user switch| Hold
  Pause -->|Explicit switch| Pin{Target confirmed}
  Pin -->|No| Hold
  Pin -->|Yes| Select[Validate selected instance]
  Select --> Budget[Reserve and verify context fit]
  Budget --> Fence[Retire or fence former writer]
  Fence --> Transfer[Validated handoff to fresh session]
  Transfer --> Attempt[New attempt same task]
  Attempt -->|Failure| Pause
  Attempt -->|Success| Parent[Original result channel]
```

**Switching.** An alternative is a suggestion only. No automatic failover or switch back, even on outages. In one transaction fence recovery, append the user decision and preserve prior outcome, delivered child IDs, unresolved tool receipts and checkout digest. Exclude completed actions from the continuation. Require evidence or human resolution for ambiguous external effects. Retain original thread, task and child relationships. Start a fresh attempt only after verifying source termination, transfer permission and target compatibility. A disabled instance cannot resume, including via a stale timer. Stop and Cancel auto-resume have separate semantics.

## Watchdog and cancellation

Track last heartbeat, meaningful progress, expected signal, configured deadline, wait reason, process birth identity, owner generation and checkpoint. Missing heartbeats trigger inspection only. Long reasoning, approvals, dependencies and healthy commands have no implicit expiry. Apply timeout actions below only to configured deadlines or bounded infrastructure operations. Distinguish a transport timeout from task expiry. Never treat silence alone as failure.

- Mark suspect and perform a bounded health query. Distinguish a remote partition from provider exit. Compare tool progress, process identity and file evidence. At a configured repetition threshold compare failure signatures, tool arguments, results and objective progress. Pause and escalate confirmed loops only. Exempt declared bounded polling with advancing cursors. Check dependency and wait-for cycles on edge insertion and stalled graph scan. Reject the closing edge, identify the blocking path and notify the lead.
- On confirmed stall close admission, preserve partial state, request interrupt, drain output, then terminate only an owned process group verified by birth token and registration. A reused PID or shared process requires inspection. Recover only under the same acceptance rules. Notify on escalation and terminal resolution. A remote grant expiring prevents additional effects but cannot prove a running process stopped.
- A turn stop interrupts one turn and suppresses its automatic wake. A tool stop addresses one cancellable operation and returns its true outcome. A task stop fences its attempts and queued input. Independent children may continue without waking that task. Subtree cancellation walks delegation ownership, root cancellation includes the lead, workflow cancellation fences all owned step runs, timers and nested calls. Observed external work requires its own grant. A remote stop remains pending until acknowledged. Closing a view has no stop semantics.
- Persist the root or scope stop epoch before enumerating descendants. Admission and finalization compare all ancestor epochs, including children created during enumeration. Drain effects in pages. Revoke open requests, recovery claims and wake deliveries. Keep evidence readable. If completion committed first, return already finished. If stop committed first, record later success as evidence and never start successors. A cancelled attempt cannot acquire more work through an old answer or late retry.
- Startup timeout reconciles a half-created checkout or process. Execution or tool timeout interrupts and verifies exit. Dependency timeout blocks with missing prerequisite IDs. Approval timeout expires and denies without consent. Idle timeout probes. Shutdown refuses new starts, drains bounded work, persists uncertain sends and detaches only supported durable owners. Timeout alone never proves rejection.
- During checkout preparation keep a marked checkout for inspection. During provider startup latch interrupt until a native turn is addressable. During tools retain partial logs and irreversible receipts. During approval use one conditional resolution. During recovery invalidate timer generation. During integration stop before mutation when possible, else finish observation of refs and conflicts before reporting. Stop offline is specified in [machines](../machines.md).

## Checkout and integration

```mermaid
flowchart TD
  Base[Pinned source H] --> A[Backend checkout]
  Base --> B[Frontend checkout]
  A --> Candidate[Disposable integration checkout]
  B --> Candidate
  Candidate -->|Conflict| Resolve[Record paths and request resolution]
  Resolve --> Candidate
  Candidate --> Tests[Verify combined commit C]
  Tests --> Review[Independent review of C]
  Review --> Compare{Target and inputs unchanged}
  Compare -->|No| Candidate
  Compare -->|Yes and authorized| Apply[Apply planned revision and verify]
```

Default delegated writes to an isolated checkout. Shared mode requires a compatible grant and explicit exposure of existing edits. Permit parallel readers of an immutable revision, one coordinated writer per checkout. Outside editors are not governed by leases. Re-read branch, index, HEAD and dirty fingerprint before mutating. Order dependencies do not select source files. Source edges pin repository identity, object IDs, base, optional authorized checkpoint and destination. A missing object or partial setup blocks admission. Setup scripts require independent trust, limits and receipts. Preserve failed checkouts and pinned refs.

Record `Plan(id, inputHeads[], targetHead, base, mergeOrder, candidateHead, treeDigest, checks[], reviewIds[], conflictPaths, grantRev)`. Prepare away from user changes. Include the exact merged commit and dependency revisions in tests and review. Require a fresh reviewer session with no write grant or authorship of that revision. Same account is not independent human approval. Changed inputs, conflict resolution, formatting or a different final merge commit invalidate checks and review. Rebuild, retest and review before integration. Never force reset, discard dirty work or infer permission to publish. Verify the target still matches and apply with an expected-old-ref guard and a safe clean-checkout update. Detect partial ref/index/file application on recovery. Preserve both refs and require repair if inconsistent. Keep the integration receipt separate from push, PR and merge receipts.

Checkpoint capture records base, included paths, content references and omissions. Show file-only restore scope across shared sessions. Offer paired native rollback only with verified adapter support, a pre-restore rescue checkpoint and independent provider and file receipts. If the second operation fails, block sends until divergence is resolved. Without native support offer a fork with explicit context instead of implying history was rewound.

## Restart reconciliation

```mermaid
flowchart TD
  Boot --> Owner[Acquire exclusive daemon ownership]
  Owner --> Restore[Verify snapshot and replay tail]
  Restore --> Fence[Load stops leases and reservations]
  Fence --> Inspect{Inspect each unresolved effect}
  Inspect -->|Proven done| Settle[Record evidence]
  Inspect -->|Live| Attach[Reattach or supervise]
  Inspect -->|Safe to replay| Queue[Enqueue same identity]
  Inspect -->|Ambiguous| Hold[Hold and request resolution]
  Settle --> Resume[Reconcile deliveries timers and admission]
  Attach --> Resume
  Queue --> Resume
  Hold --> Resume
```

On failure to verify history isolate the affected aggregate. Never reconstruct unresolved calls from the last visible assistant text. Match processes, native sessions, Git markers and destination receipts before opening their lanes. Reconcile stop requests first. A lost runtime callback is expired, then reissued only as a new request after checking the operation. Advertise recovering until the control plane is consistent. Other lanes may become ready independently. Persist recovery progress and rerun idempotently after a second crash.
