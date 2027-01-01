# P1 collaboration, settlement and operations

Use the [same transaction protocol](../orchestration-v2.md#command-processing-and-persistence) for each transition. These requirements extend the minimum P0 receipts and notices.

## Roles and delegation templates

`Role(id, version, extends?, instructionRef, preferredTargets[], modelOptions, requiredCapabilities, allowedTools, permissions, spendGrant?, isolation, delegationScope, outputSchema, completionRules, verificationRules)`. Start with implementation, research, review, security, testing, architecture, documentation, debugging, release and performance roles. Built-in, user and project namespaces have explicit qualified names. Templates add a typed brief, required artifacts, sources, role references and suggested recipients. Templates do not launch work.

Resolve immutable parent versions in acyclic order, reject missing versions, hidden name collisions, incompatible options, unknown tools, unsafe expressions or invalid output schemas. Intersect permissions and tools, take stricter caps and isolation, union mandatory verification and retain attributed instructions. Preferences are overridable within explicit pins. A role may restrict delegation but cannot create a grant. Store the resolved digest and contributing versions on the task. Revalidate authority on retry. A changed role needs an explicit upgrade for existing work. Validate returned structured output and evidence against the pinned schema before satisfying a dependency. Invalid output produces actionable findings, never an implicit pass.

## Messages and requests

```text
Envelope<T> = {v, messageId, channelId, sequence, sender:Actor, recipient:Actor,
  rootId, sourceTask, sourceAttempt, sourceRun, destinationTask, destinationAttempt,
  correlationId, causationId?, sentAt, expiresAt?, kind, payload:T, artifactRefs[]}
Actor = {environmentId, principalId, threadId, taskId?, attemptId?}
Delivery = {messageId, recipient, state, claimGeneration, lastTryAt?, receivedAt?,
  acknowledgedAt?, outcomeRef?, error?}
```

An actor is derived from the authenticated connection and execution binding. A caller cannot supply someone else's identity. A channel grant binds endpoints, project, allowed message kinds, byte quota and expiry. Parent and assigned child receive scoped routes. Sibling channels require explicit named grants. Broadcast creates separate receipts. Treat all model output and artifact contents as untrusted data. A finding cannot change grants, override system instructions, impersonate a user or trigger a shell command. Redirection is a privileged command. Payload text alone never changes the objective.

- `note | progress | partial | finding | review | result` carry text or typed evidence, revision and artifact references. Progress may coalesce before commitment. `question | clarify | blocker` include request ID, answer schema, deadline and blocking scope. `answer | ack | redirect` reference an earlier ID and version. Reject unsupported schema versions before delivery.
- Allocate sequence per sender-to-recipient channel in the producer transaction with the outbox. Persist inbound messages under unique sender scope and message ID before acknowledging. Same ID with changed content fails. No global order across channels. Reorder within a bounded gap window, request missing ranges, persist explicit expiry markers and never skip a blocking request. Buffer offline within quotas. Return pressure to senders when durable queues fill.
- Delivery states: pending → claimed → durably received → observed or answered. Expired, rejected and uncertain are distinct. Transport receipt does not mean a person or model saw the message. A consuming read claims an exact completion ID, returns a replayable response and waits for acknowledgement. Once a provider dispatch is in flight, a read reports its state without racing another send. Reconcile unknown sends before releasing the claim. Status and list remain read-only.
- Requests bind origin environment, task, attempt, run, operation digest, grant revision, provider request ID, session generation, audience and expiry. First valid answer, timeout or cancellation wins by conditional write. Return prior identical answer receipt, reject a conflicting answer. A lead may answer factual clarifications only within existing instructions. Execution approvals require an authorized principal. Secrets use an out-of-band owner-local input path. Never send them through task messages. A lost callback expires the binding even when the transcript survives.

## Result delivery and background work

```mermaid
sequenceDiagram
  participant C as Children or background jobs
  participant I as Durable inbox
  participant U as User notifications
  participant L as Lead lane
  C->>I: Commit outcome and delivery
  I->>U: Independent notification receipt
  alt Explicit stop
    I->>I: Retain for inspection only
  else Busy or waiting tool
    I->>I: Queue or satisfy registered wait
  else Idle and authorized
    I->>L: Claim one generation of pending IDs
    L-->>I: Dispatch receipt or uncertain
  end
  C->>I: Late result joins next generation
```

Bind results to source task, attempt, run, completion event and destination. Track `Wake(thread, owningRun, generation, messageIds, stopEpoch, commandId, state)`. Serialize claims with user messages and stop. First satisfy a registered consuming wait. On timeout, caller disconnect or abandoned wait atomically restore eligible unconsumed IDs to automatic delivery. An explicit stop always wins over future wakes. A user message arriving first can take the queued evidence in its turn with the same claim. Otherwise deliver after the current turn. Batch by parent and generation up to context limits, leave overflow queued. Concurrent results after claim join the next generation. Recheck authority and budget before sending. Never create one continuation per reconnect. Preserve the lead's current task when handling a result. Provider acceptance and local acknowledgement can diverge. Reconcile by stable ID or mark uncertain and surface the original result for manual inspection.

Register `BackgroundJob(owner, nativeRef?, kind, waitPolicy, deadline, lastCursor, status, outputRef, recoveryClass)` before managed launch. Support observed provider jobs, daemon-owned commands, CI watches, scheduled runs and remote tasks. Bound output and keep a paged tail. A wait marks required jobs or requests user action. Unknown native IDs fail explicitly. A detached job must have an owner able to inspect or cancel it. Process-bound jobs lost on restart become interrupted, with last output preserved. Resume supported external watches from cursors. Honor required jobs when deciding final completion.

User notices have their own key (event, user, channel), delivery retry and read state. Child success/failure, review, question, permission request, quota recovery, background exit, machine availability, PR check revision, schedule occurrence and workflow completion create deduplicated notices. Only subscribed, actionable events may also create a wake. Coalesce noisy status transitions, retain blocking items in the inbox. A dismissed notification cannot acknowledge an agent result. No model turn for a cosmetic change. Closing the application may stop the local daemon. Persist obligations before exit and reconcile on restart. Only a surviving authorized owner can continue offline.

## Context, handoff and compaction

Use [handoff priorities](../orchestration-v2.md#handoff-budget). A delegate normally receives its brief, role, scoped constraints and explicit sources. Do not clone the parent's transcript. A continuation, fork or provider handoff carries a manifest identifying the precise selected source range, target, model window evidence, tokenizer or estimator version, per-section costs, reply reserve, omissions and transfer digest. Require positive remaining capacity after tools, attachments and mandatory input. Unknown capacity requires a conservative verified lower bound or a user-visible hold.

1. Default to provider-native automatic compaction. Support a custom per-provider threshold against usable model context where the adapter can enforce it. Project the next input and reserve space for output. Report unsupported controls. Never silently substitute a paid summary model. Default idle behavior compacts eligible conversations on return before sending queued input. Alternatives are before prompt cache expiry using a trustworthy expiry signal, or disabled. Unknown expiry skips pre-expiry work. Idle means no active mutation, stream, approval or unresolved delivery. Manual `/compact` routes through the application. Serialize all triggers by session generation, check budget and authority and reject stale preparation. Use portable reconstruction for authorized provider changes, preview sensitive content and exclude it unless explicitly approved for that destination. Credentials, hidden reasoning and reusable approvals are always excluded.
2. Snapshot immutable source cursor H, prior summary digest, attempt, target, pending requests and stop epoch. Keep the original transcript. Structure memory as objective, exact user constraints, decisions with origin IDs, files and revisions, outstanding obligations, unfinished children, unresolved requests, prior failures, evidence and next steps. Keep instructions verbatim outside generated prose. Rehydrate approvals as references to live requests, never authorization. Exclude hidden reasoning, credentials, native handles and unrelated private content.
3. Continue journaling input beyond H. Validate summary coverage, mandatory IDs, reference access, redactions and token fit. Under a short conditional transaction compare source generation, previous summary and current head. Append a complete tail after H and recompute fit. If history was rewritten, a grant changed or the tail no longer fits, discard and prepare again. Do not compact across unresolved tool pairs without carrying the complete pair or blocking. Serialize adoption with runtime sends.
4. On failure retain the old context and every queued input. Continue only if it still fits. If a native mutation may already have happened, inspect its identity before reuse. A fresh session uses the last verified manifest and one injection receipt. Unknown acceptance of the associated paid turn still blocks dispatch. Keep summaries versioned and revocable. Compaction never deletes source evidence.

## Manual settlement

Settle and Reopen are explicit authorized thread commands. Pin, archive, PR creation, merge, cancellation and workspace deletion remain independent. A settled thread can still receive a blocking request. Without authorized hooks the organization revision changes in one transaction and no script runs.

- Resolve a trusted project manifest of ordered before and after hooks. Pin script ID, executable and argument vector, working directory, digest, environment allowlist, phase, permissions, timeout, retry classification and required artifacts. Require explicit user authorization for that version and destination. Never auto-run a script added by a checkout. Revalidate trust before each effect. No secrets in argv or history.
- Record `Settlement(thread, generation, requestedBy, head, dirtyDigest, manifestDigest, state)` and `HookRun(generation, hookId, attempt, effectId, start, end, exit, outputRef, artifactRefs, outcome)`. Serialize one generation per thread and mutating jobs per checkout. Check for active writers, shared ownership and changed worktree. Defer unsafe hooks without cancelling work. Read-only validation can use a frozen checkout.
- Open → validating → settled → post-actions complete or attention. Before hooks can check formatting, lint and tests. Failure, timeout or cancellation before commit leaves the thread open with evidence. A formatter that edits files requires separate write approval, preserves the diff and invalidates affected reviews. Revalidate the actual revision, script digest and generation immediately before settlement. Commit settlement and after-hook intents together.
- After hooks may generate artifacts, notify or clean explicitly owned outputs. Failure leaves the thread settled with an actionable failed hook. Show paged redacted output and exit status per attempt. Retry only the failed hook and downstream dependencies after rechecking inputs. Automatic bounded retry requires declared idempotence and confirmed nonexecution or safe repeat. A process start or command-written signal alone never means success.
- Cancellation interrupts only the targeted script. On timeout use the P0 interrupt protocol. Reopen invalidates unstarted hooks and requests safe cancellation of in-flight hooks. Record already-applied changes. On restart inspect process and durable completion markers. Uncertain side effects require reconciliation. Never undo files automatically.
- Worktree cleanup is a separate destructive effect with explicit authorization for the exact target and revision. Refuse shared, active, dirty, untracked, unpublished, unintegrated or still-referenced work. Preserve rescue references and artifacts. Never delete the project or workspace record through Settle. A cleanup refusal leaves user work accessible.

## Subscriptions and observability

- One overview stream per environment, one shared detail stream per visible thread/attempt and lazy pages for expanded tools and artifacts. Authorize each range and revoke subscriptions on permission changes. Capture snapshot and high-water cursor consistently, buffer later events while paging, install state and cursor together, then drain in sequence. Expired cursors, missing ancestors, gaps or failed reducers force a fresh snapshot. Require synchronization acknowledgement after reconnect. Guard stale callbacks with a subscription generation.
- Bound per-client unsent detail to a proposed 2 MiB or 512 records. Coalesce transient text by item, replace partial text with snapshots, flush on terminal boundaries. Preserve committed ordering. On overflow signal resync and close that stream. Never block provider ingestion behind a slow view. Cap command tails, page historical bodies and virtualize large graphs. Match native and managed children only by explicit correlation. Keep pending approvals visible across collapsed trees.
- Propagate OpenTelemetry-compatible trace ID, span ID, parent span ID and links across asynchronous effects. Structured records carry environment, project, thread, task, attempt, run, pseudonymous provider session, command, effect and message IDs where assigned. Use null for inapplicable fields. Include workflow/step, trigger, checkout and recovery generation. Capture scheduling and queue spans, provider startup, first delta, tool duration, delivery, compaction, retry, quota, cost quality, policy decision, explicit switch, worktree, integration and failure reason. Link a late result to both original execution and accepting run.
- Keep identifiers out of metric labels. Aggregate rates and histograms by operation, driver and outcome. Buffer sampled spans in memory, count dropped diagnostics and export only by opt-in. Durable permission, budget and execution records survive sampling. Avoid database rows per token. Local inspection joins existing receipts, history and spans. Export allowlisted fields with pseudonyms and coarse time, stripping prompts, raw outputs, credentials, URLs, attachments, private paths and hidden reasoning. Preview exports and recheck access.
- Storage settings preserve conversations, archived threads and agent history until explicit deletion. Default usage history to 92 days. Automatic worktree and checkpoint deletion start disabled. Rotate sanitized diagnostics at 14 days and earlier at configured byte limits. Clean only unreferenced temporary artifacts after seven days. Keep durable execution evidence separate from expiring logs and usage reports. A configurable maintenance job previews candidates, rechecks references under a generation fence and journals cleanup for restart. Block removal of unmerged work, pending recovery evidence and active accounting records even under disk pressure. Compact event prefixes only after a versioned checksummed snapshot and verified tail replay. Protect pending requests, unacknowledged transfers, open reservations, audit and rollback references. Retain minimal dedupe tombstones through every permitted retry window. Reject requests outside that window. Erase content and revoke references on authorized deletion, prevent resurrection from stale replicas. No pruning when recovery provenance is missing.

## Supervision across instances

Open a child from ordinary chat by environment and task ID. Show its attempt, actual account alias, model, machine, workspace provenance, enforcement status and outstanding decisions. Restore the lead draft and scroll anchor on return. Agents and Tasks are projections of existing work. A new child never requires opening that view. Scope access by destination grant, independently of organization membership.

Route results to the logical parent inbox even when its provider changes. Fence old session wakeups by binding generation. Revalidate audience and transfer scope before delivering queued content to a new instance. Keep denied payloads at source and show a pending reference. Preserve review invalidation and undelivered obligations through compaction. Include sanitized instance ID and binding revision in diagnostics.
