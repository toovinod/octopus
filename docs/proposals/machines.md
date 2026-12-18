# Proposed machine and cloud boundary

Status — local execution exists. Remote pairing, a managed host and mobile are future work. Boat.dev is the first managed infrastructure provider. Its runtime capabilities still need verification.

## Execution destinations

- **Local** runs the daemon on the current computer, for example the user's MacBook.
- **Remote** connects a user-managed machine, including another MacBook, bare metal or a DigitalOcean droplet. Octopus does not own its billing or shutdown.
- **Cloud** allocates an Octopus-managed workspace through a host adapter. Start with Boat.dev. Keep vendor IDs and lifecycle calls inside that adapter. Future hosts implement the same capability negotiation and receipt lookup.

Classify by provisioning ownership, independent of OS or network. Persist one stable environment ID per enrolled machine. A new provisioned identity must never inherit a previous machine's grants by reusing its name.

## New chat

With one local target, preserve the current short path. With multiple targets, show the machine choice before selecting the workspace and provider. Display availability and the resolved checkout. On disconnect preserve the draft and show the unavailable target. Never run a remote request locally by fallback. Confirm the actual target again at dispatch.

Machine identity must survive a URL or tunnel change. Scope projects, sessions, drafts, history cursors, provider instances and approvals by environment. One connection owner per environment handles retries and resubscription. Distinguish reachable from synchronized. A resumed phone should first refresh summaries, then subscribe to visible detail.

## Client access and agent delegation

Pairing a device for the user and authorizing an agent to work on another machine are separate grants. The destination checks every operation. A lead must satisfy the [project selection and delegation policy](orchestration-v2.md), the local grant and the remote grant. Carry the originating team and actor across the boundary. A remote child cannot gain a new delegation budget by connecting back through a different route.

Verify destination identity before sending scoped proofs. Authenticate natively with each provider on its execution host where supported. Store application-managed secrets through that host's secure store (Keychain, Windows Credential Manager or Linux Secret Service where available). If unavailable require an approved secure backend or interactive authentication. Never copy provider credentials automatically, including via SSH bootstrap, image, transcript, environment export or checkpoint transfer. Never downgrade transport or let a failed remote preview resolve to the client's localhost. A relay account cannot substitute for an execution grant. Revoke access independently of tunnel cleanup. Treat terminal access as the ability to act as the host OS user.

Keep a stable operation ID at both ends of remote launch. If the acknowledgement disappears, query the destination for the original operation. A disconnected host is neither proof of failure nor permission to launch elsewhere. Reconnect subscriptions from applied cursors. Recheck authority before accepting a delayed result or forwarding an answer.

## First remote milestone

Use two disposable machines with colliding project names. Design authenticated pairing, transport encryption, revocation and per-operation authorization before exposing RPC. The current loopback bearer token and origin checks are local mechanisms. Keep the daemon private. A network route alone conveys no permission. Authorize terminal, workspace reads, edits, approvals and secret management separately.

Start a worker on B from A, disconnect A, reopen the thread and reconcile sequence gaps. Revoke the client and verify that fresh and already-open requests lose access. Check wrong-machine paths, stale responses, interrupted uploads and simultaneous clients. Keep Git, PTYs, provider credentials and execution on B.

For a handoff, first account for active children, pending input, dirty files, staging, unpushed commits, submodules and large-file content. Freeze the source revision and show the transfer manifest and exclusions. Exclude credentials and ignored files. Refuse unsupported content explicitly. Prepare a separate destination checkout and verify the base, file contents and diff before activating it. If the source changed meanwhile, reconcile again. Keep source history and unsent work available on failure. A handoff cannot move a running process.

## Boat.dev acceptance gate

Run one identical non-sensitive repository and workload on Boat.dev after authorization for provisioning and charges. Verify supported APIs and terms first. Record evidence for each item rather than scoring marketing promises.

- Can the Octopus daemon, Git, a PTY and required provider tools run under the available OS and permissions?
- Measure provision to first useful output, warm resume, parallel builds, idle memory, disconnect survival and reconnect latency.
- Stop and restore with dirty files. Check disk persistence, region, deletion guarantees, network isolation, credential injection and revocation.
- Calculate total cost for active compute, idle storage, snapshots and egress. Verify cancellation and cleanup after partial provisioning.

Keep allocation separate from execution. A host integration should provision, report health, suspend, resume and release a machine with stable operation IDs. A timed-out create must be reconciled before retry to avoid duplicate billing. No vendor-specific lifecycle belongs in the chat renderer.

### Idle suspension

Only managed cloud machines qualify. Default to 15 minutes of continuous idle time, user/project configurable or disabled, **only** after proving persistence of dirty and untracked files, checkpoints, daemon state and credentials across suspend and resume. Otherwise disable automatic suspension and surface ongoing costs. Suspension never implies deletion or zero storage charges.

A host controller outside the guest records last activity, idle generation, blockers and the next due time. Active agents, reasoning, tools, builds, transfers, occupied terminals, recovery dispatch and unresolved effects prevent suspension. A disconnected desktop is not evidence of idleness. Waiting work qualifies only when fully checkpointed with an independent authorized wake owner. At expiry obtain a guest quiescence receipt, fence new admissions, recheck generation and persistence, then request suspend once. Race new work through the same fence. Inspect ambiguous outcomes before retry. On wake verify identity and workspace manifest, reconcile operations and reopen admission. Hold on mismatch. If persistence cannot be guaranteed within remaining spend, stop admitting paid work and warn before exhaustion.

## V2 supervised execution protocol

The same typed operations serve in-process local execution, a paired peer and an allocated sandbox. The local route calls the service directly. A peer uses an authenticated channel. A sandbox must first acquire an environment identity. Provisioning is independently receipted and subject to explicit spend authorization. A stopped sandbox with an uncertain allocation remains charged as uncertain until the vendor confirms release.

```mermaid
sequenceDiagram
  participant A as Supervising daemon A
  participant B as Execution daemon B
  participant G as Git and provider on B
  A->>B: Discover authorized projects and capabilities
  B-->>A: Identity revisions and constraints
  A->>A: Commit intent grant and escrow
  A->>B: Launch with stable operation ID and pinned base
  B->>B: Check grant and store receipt before execution
  B->>G: Prepare isolated checkout and start
  B--xA: Acknowledgement lost
  A->>B: Inspect original operation and resume from cursor
  B-->>A: Same attempt and pending request
  A->>B: Bound answer if authorized
  B->>G: Apply answer once
  G-->>B: Completion and artifact digests
  B->>A: Result and final usage
  A->>A: Commit inbox and lead delivery
  A-->>B: Acknowledge through sequence
```

### Protocol and ownership

1. **Pair.** Authenticate both endpoints, confirm machine identity out of band and bind a public key fingerprint, link ID, environment ID, key epoch and revocation state. Pairing challenges are single-use, time limited and excluded from prompts. Issue a short-lived code bound to the intended host and challenge. QR encodes the same single-use invitation. Redeem atomically after device proof and fingerprint confirmation. Rate-limit failures. Never persist raw codes. SSH onboarding verifies the host key before starting or locating the private daemon and uses the same enrollment. Support HTTPS and Tailscale routes with authenticated peer identity on both. Store link metadata and protected device key references across restarts. Expire or revoke links by epoch, close active channels and reject stale tokens. Retry transient disconnects with capped jitter, authenticate again and synchronize cursors before enabling controls. Rotate keys through a verified channel. A replacement machine requires fresh authorization. Encrypt transport end to end across relays.
2. **Discover.** Negotiate schema versions and required features. Return an access-filtered catalog of project IDs, repository identities, OS, architecture, tools, capacity, provider instances and supported isolation modes with revision and expiry. No environment variables, account secrets or reusable credentials. Map a canonical repository identity to an explicitly selected destination project. Ambiguous matches, multiple roots or local-only repos require a recorded mapping. A caller path is never destination authority.
3. **Bind.** A owns task lineage, grants, desired state, global budget and delivery to the lead. B owns actual process, provider session, local approvals, checkout and observations. Persist `RemoteBinding(home, task, attempt, destination, project, operationId, grantId, epoch, escrowId, state, remoteRun?, appliedSeq, acknowledgedSeq)` at A. B stores the reciprocal mapping with unique `(issuer, operationId)` and immutable digest. Route changes preserve identity. Revoked links cannot fetch old results.
4. **Exchange.** Operations are discover, prepareTransfer, putChunk, launch, inspect, send, respond, stop, renew, subscribe, fetchArtifact and acknowledge. A versioned envelope carries sender, recipient, link epoch, scoped grant, operation ID, command ID, payload digest, deadline, nonce, trace context and expected attempt. Authenticate channel, expiry, audience, nonce and digest before admitting a request. Retransmission uses a new transport nonce and the same operation ID. Return accepted receipt, pending, completed evidence, typed refusal or unknown. Reject unsupported versions and expired replay keys, never reinterpret them as new requests.
5. **Prepare.** Resolve provider on B under both project policies. Verify B can access the pinned revision. Fetch from an authorized origin or transfer missing committed objects using a verified bundle. Dirty content requires separate consent and a reviewed checkpoint manifest. Apply in a temporary checkout with path, symlink, submodule, size and digest checks. Reject traversal, case collisions, missing LFS content and unexpected hooks. Create a marked worktree and verify base before approved setup. Grant write access only to that checkout. Failure leaves the source intact.
6. **Supervise.** B records launch receipt and execution effect in one local transaction. A retries lookup first after loss. A positive receipt reattaches. Only a definitive absence under the same durable namespace permits retransmission of the same key. Unknown retention, lost database or changed identity holds the job. An undelivered intent on A cannot become a second local or remote worker.
7. **Stream.** Keep monotone sequence per direction per binding, cumulative acknowledgements after commit, and bounded unacknowledged windows. Use [message receipts](v2/collaboration.md) end to end. Reject stale attempts. A gap requests replay or a versioned snapshot including outstanding questions, stop epoch, usage and incomplete transfers. Live deltas may be coalesced. Durable results and permissions may not be dropped. Approvals originate on B. A may relay a single answer for an authorized principal. B revalidates the exact request and native handle.
8. **Partition.** B's daemon runs independently of the desktop. Previously authorized work continues through disconnect until completion, cancellation received at B, exhausted resources or spend, authorization expiry or a configured deadline. No one-hour cutoff or link heartbeat renewal requirement. Separate link lifetime, execution authorization and local worker leases. Enforce signed scope and reserved resources locally. Require online admission for additional descendants or new authority. If B cannot enforce the grant, refuse unattended launch. A shows last contact and pending cancellation, fences wakes, sends stops and revocations first on reconnect and holds reservations until B proves termination. Never reassign ownership solely by timeout.
9. **Finish.** Transfer immutable result, provenance, final ledger deltas and optional artifacts by digest and size. Reauthorize reads, bound decompression and resume by verified chunks. Apply each usage movement once. Persist the result and wake intent before acknowledgement. Allow delayed evidence after stop without reopening a task. Verify transferred revisions locally before integrating. Garbage collect unreferenced staging after expiry. Protect unacknowledged results and unpublished user work.

Moving an existing thread uses the handoff manifest above, a new binding generation, and an explicit cutover after destination verification. A failed cutover preserves the original writable owner or leaves both fenced until ownership is proven. Delegation instead keeps the original lead active.

## Octopus Connect

P1 M09 extends the same destination executor used locally. See [identity](v2/identity.md) and [contracts](v2/tools.md#registry-and-destination-contracts). Account-backed discovery is optional for local operation. A personal laptop, Linux server, SSH host and headless workstation register durable environment IDs pinned to device keys. A Boat.dev allocation binds its workspace ID and current verified host key separately. A rebuilt host cannot inherit a grant merely by reusing a hostname.

- **Install and upgrade.** Distribute signed OS/architecture daemon packages with versioned manifests. SSH onboarding verifies host identity, previews install path and service user, checks signature and digest on destination and starts a user service independent of SSH and desktop lifetime. Preflight protocol compatibility and durable state backup. Drain new claims, reconcile active processes and defer disruptive replacement until safe. Probe readiness before committing the upgrade. Revert compatible binaries on failure or enter recovery-only mode if storage advanced.
- **Transport.** Register address hints separately from identity. Prefer authenticated direct HTTPS including Tailscale. If unreachable, negotiate an outbound relay channel with end-to-end authenticated encryption pinned to paired keys. Bind challenges to both peers, protocol, nonce and expiry. Reject replay, key mismatch and downgrade. Relay sees routing metadata only. Changing route resumes the same cursor and operation ID. Expose route, round trip, last acknowledged sequence, pending stops, transfer progress and sanitized failure cause.
- **Execution.** Resolve each child separately. A local Codex lead can keep editing while Claude runs on Linux, Codex locally, OpenCode on a paired laptop and a reviewer on Boat.dev, subject to actual adapter support. Recheck project enablement, grants and workspace evidence at each destination. Provision Git bases by verified object identity or use an authorized ordinary folder or protected manifest. Validate transfer paths, size, digest, symlinks and recipient access before publication. Return patches as inspectable artifacts. Apply only after a separate integration decision.
- **Terminal.** A dedicated interactive shell grant binds actor, host, root and PTY ID. A root identifies start directory only unless sandboxed. Separate attach/read from input, resize and stop. Sequence bounded output with gap indicators. Reattach by identity, never replay uncertain keystrokes or spawn on reconnect. Recheck authorization on attach and input. A dropped viewer leaves owned work running. Revoke input and close grant-owned shells safely on revocation.
- **Partition.** Destination SQLite owns acceptance and progress. Keep local intent pending until receipt lookup resolves uncertainty. Deliver approvals against exact run and action digest. Replay durable child completions through M06 even when the lead was offline. Missing capability, revoked grant or unreachable host never routes to local. Test direct-to-relay transition and destination reboot during acceptance before enabling remote launch.
