# P2 programmable workflows and triggers

Required V2 scope. A workflow is a versioned producer of [ordinary commands](../orchestration-v2.md#command-processing-and-persistence). The lead remains free to make dynamic decisions inside an agent step or outside any workflow. No second provider runner, Git implementation, approval system, outbox or scheduling loop.

## Authoring and validation

Use a closed, versioned JSON representation validated with Effect Schema. Start with JSON files in a proposed project directory and a TypeScript builder that emits the identical representation. JSON permits review, canonical digests, remote transport and validation without importing project code in the daemon. A TypeScript generator runs only as an explicitly trusted build action. Reject functions in the artifact. YAML may later parse into the same model with duplicate keys, tags and alias expansion disallowed. A visual builder would edit the same graph and preserve IDs. Neither additional frontend is required to execute a definition.

Discovery reads bounded files under the trusted project root. It never activates them on checkout. Validate references, types, expressions, reachability, required capabilities, timeouts, allowed commands and permissions before publication. Reject general graph cycles and recursive workflow calls. Loops use explicit maximum iterations and a terminal exhausted branch. Store canonical bytes, schema version, definition version, digest, role/script digests, project, author and authorization revision. Immutable versions remain available to active and replayable runs. A changed digest under the same version fails. Revocation blocks new effects including from already running definitions.

```text
Definition = {schema:2, id, version, inputs:Record<Name,Type>, outputs:Record<Name,Expr>,
              steps:Step[], deadlineMs?, onFailure?:Step[], onCancel?:Step[]}
Step = {id, kind, needs?:StepId[], when?:BoolExpr, args:TypedObject,
        timeoutMs?, retry?:{maxAttempts,classes[],delayMs}, onFailure?:Step[]}
Kind = agent | tool | script | review | gate | branch | parallel | foreach |
       join | repeat | workflow | wait | redirect | integrate | publish | report
Expr = literal | typed path | bounded object/array | allowlisted pure comparison
StepKey = (runId, nestedPath, stableStepId, iteration, fanKey, attempt)
```

Paths beginning with $ resolve immutable typed values. Inputs and step outputs are schema checked at both boundaries. Never interpolate paths into shell syntax. Only typed comparisons and Boolean combinators are evaluated. Sequential steps declare needs. Independent ready nodes may run together. A child graph may reference only initialized ancestors. A join declares all, any or quorum, required result types and loser policy. Order outputs by stable key. Each foreach snapshots distinct fan keys before scheduling. A false condition records skipped. Require optional types for skipped outputs. Page expansion without imposing a total count.

## Authorization on enablement

Resolve project defaults then workflow overrides within the invoking user's authority. On enablement show the exact definition, destination, triggers, access and sensitive actions. Persist a [versioned grant](tools.md#user-and-daemon-controls) once. Subsequent matching invocations need no repeated enablement prompt. Recheck the grant at admission and before each effect, including after downtime.

- Read-only permits approved inspection. Approval-required gates mutations. Auto-accept edits covers scoped file edits only. Full-access permits operations within the granted runtime boundary. Custom enumerates allowed capabilities. Refuse an adapter that cannot enforce the selected mode.
- A continued thread retains its existing runtime mode. Intersect it with workflow and project authority. If insufficient, block with the missing permission. Never upgrade a thread in response to workflow content.
- Require explicit, separately scoped authority for spending, publication, deployment and destructive actions in every mode. A standing authorization must cover the actual target and bounds. Preserve revision-specific gates where required. Uncovered actions wait for the user.
- On definition change compare immutable versions and resolved authority. Rebind only a verified equivalent or narrower trusted definition within the approved scope. Expanded rights, changed trust or unverified behavior require reauthorization. Disable or revoke fences queued work. Trigger payloads and agent instructions cannot edit grants.

## Execution

```mermaid
flowchart TD
  Trigger --> Validate[Resolve immutable definition and grant]
  Validate --> Run[Commit run and ready step keys]
  Run --> Queue[Shared scheduler]
  Queue --> A[Agent task with dynamic delegation]
  Queue --> B[Tool or script effect]
  Queue --> Gate[Durable human wait]
  A --> Join[Validate outputs and join]
  B --> Join
  Gate --> Join
  Join -->|More ready work| Queue
  Join -->|Failure policy| Pause[Pause or bounded recovery]
  Pause -->|Explicit resume| Queue
  Join -->|Complete| Report[Commit result and notify]
```

Store run identity, trigger key, pinned definition, grant, deadline, stop epoch, current state and immutable input references. Each step has a stable logical path, attempt ordinal, state, typed outputs or error, effect or task links and dependency counters. A unique predecessor-completion record decrements a counter once. In one decision transaction accept the completion, store output digests, bind variables, enqueue newly ready commands and write history. No recursive execution inside the transaction. The shared scheduler pages large expansions.

- Run states: queued → active ↔ waiting or paused → completed, failed or cancelling → cancelled. Step states: blocked → ready → claimed → running → waiting, verified, skipped, failed or cancelled. A resolved wait restores ready with its saved signal. Only verified outputs satisfy required dependencies. Failure branches must explicitly recover or propagate. End cleanly when no unresolved obligations remain.
- Agent steps use delegate_task with a workflow grant. Agents may coordinate specialists under the same instruction and budget rules. A step completes on the required task result and evidence, including required descendants. A review binds a new independent task to a revision. A redirect addresses an existing worker. Tool, script, integrate and publish each issue one scoped effect through the normal service. A nested workflow pins its definition digest and returns a child run reference. It inherits caller restrictions, root budget and stop ancestry.
- Persist branch choices, input digests, fan membership, timestamps used by decisions and loop counters. Do not recompute a prior decision against current files. Unique wait key and signal ID make early arrival, duplicate wake and timeout race safe. Buffer an early signal only for an authorized correlation with expiry. Pause prevents new work, records in-flight outcomes and queues signals. Resume consumes each satisfied wait once.
- On restart recover open effects first. Reuse verified results and resume at the earliest incomplete dependency. Retry transient, known-safe failures with a new step attempt and the same logical external operation key if still reconciling. A new external intent requires an explicit new command. Uncertain publication blocks later steps. Cancel fences all owned work and late events. Only independently authorized, non-destructive finalizers may run on cancellation. A failed finalizer remains visible.
- Keep run history, decisions, approvals, artifact references and dedupe tombstones after pruning disposable evaluation data. A pruned run key returns a retained reference or HistoryPruned, never a fresh execution.

## Example definition

Illustrative JSON for the proposed schema. The project publishes the referenced role, tool and script versions separately. Paths are scoped to the current iteration. A repeat exposes only the verified output named by its successful iteration. In the first iteration the two changes come from the original workers. After rejection the redirect steps await revised commits and atomically replace the loop's next input pair. Each candidate is prepared afresh from the pinned base. Review failures are findings. A crashed reviewer is an execution failure.

```json
{
	"schema": 2,
	"id": "feature",
	"version": 1,

	"deadlineMs": 14400000,
	"inputs": { "request": "Text", "base": "Revision", "target": "BranchRef" },
	"steps": [
		{
			"id": "plan",
			"kind": "agent",
			"args": { "role": "project/architecture@1", "brief": "$input.request", "source": "$input.base" }
		},
		{
			"id": "api",
			"kind": "agent",
			"needs": ["plan"],
			"args": {
				"role": "project/backend@2",
				"brief": "$plan.backend",
				"source": "$input.base",
				"isolation": "isolated"
			}
		},
		{
			"id": "web",
			"kind": "agent",
			"needs": ["plan"],
			"args": {
				"role": "project/frontend@1",
				"brief": "$plan.frontend",
				"source": "$input.base",
				"isolation": "isolated"
			}
		},
		{
			"id": "quality",
			"kind": "repeat",
			"needs": ["api", "web"],
			"args": {
				"maxIterations": 3,
				"initial": { "api": "$api.commit", "web": "$web.commit" },
				"steps": [
					{
						"id": "combine",
						"kind": "tool",
						"args": { "tool": "prepareCandidate@1", "base": "$input.base", "heads": ["$carry.api", "$carry.web"] }
					},
					{
						"id": "check",
						"kind": "agent",
						"needs": ["combine"],
						"args": { "role": "project/testing@1", "source": "$combine.commit", "suite": "project/verify@3" }
					},
					{
						"id": "inspect",
						"kind": "review",
						"needs": ["check"],
						"args": {
							"source": "$combine.commit",
							"criteria": "$plan.criteria",
							"checks": "$check.evidence",
							"independent": true
						}
					}
				],
				"until": { "all": ["$check.passed", "$inspect.approved"] },
				"output": { "commit": "$combine.commit", "review": "$inspect.id", "checks": "$check.evidence" },
				"onRepeat": [
					{
						"id": "fixApi",
						"kind": "redirect",
						"args": { "worker": "$api.task", "feedback": ["$check.findings", "$inspect.findings"] }
					},
					{
						"id": "fixWeb",
						"kind": "redirect",
						"args": { "worker": "$web.task", "feedback": ["$check.findings", "$inspect.findings"] }
					}
				],
				"next": { "api": "$fixApi.commit", "web": "$fixWeb.commit" },
				"exhausted": "pause"
			}
		},
		{
			"id": "consent",
			"kind": "gate",
			"needs": ["quality"],
			"args": {
				"principal": "user",
				"operations": ["integrate", "publish"],
				"revision": "$quality.commit",
				"target": "$input.target",
				"expectedHead": "$input.base"
			}
		},
		{
			"id": "apply",
			"kind": "integrate",
			"needs": ["consent"],
			"args": {
				"revision": "$quality.commit",
				"target": "$input.target",
				"expectedHead": "$input.base",
				"grant": "$consent.integrate",
				"review": "$quality.review",
				"checks": "$quality.checks"
			}
		},
		{
			"id": "pr",
			"kind": "publish",
			"needs": ["apply"],
			"args": { "head": "$apply.commit", "target": "$input.target", "grant": "$consent.publish" }
		},
		{
			"id": "ci",
			"kind": "wait",
			"needs": ["pr"],
			"timeoutMs": 3600000,
			"args": { "event": "ci.completed", "pr": "$pr.id", "head": "$apply.commit" }
		},
		{ "id": "finish", "kind": "report", "needs": ["ci"], "args": { "url": "$pr.url", "checks": "$ci.conclusion" } }
	],
	"outputs": { "report": "$finish.summary" },
	"onFailure": [{ "id": "explain", "kind": "report", "args": { "failure": "$failure.safeSummary" } }]
}
```

Here integrate prepares the local feature branch for a PR against the unchanged target, with no merge into that target. The gate records two distinct single-use decisions scoped to those specific effects. A changed target, different commit or revoked grant stops publication. CI failure reports failure, never a green feature. A missing visual approval still blocks visual implementation. For an unbounded product investigation use conversational delegation instead of forcing this graph.

## Schedules

```text
AgentBrief = {brief:Text, role?:RoleRef, target?:Target, source:Source, limits?:Limits}
WorkflowRefWithInputs = {definition:WorkflowRef, inputs:ValidatedValue}
ScheduleSpec = {project:ProjectId, environment:EnvId, action:AgentBrief|WorkflowRefWithInputs,
  cadence:Once(instant)|Interval(anchorUTC,periodMs)|Cron(fiveFields,ianaZone),
  start?:Time, end?:Time, missed:skip|latest|boundedAll, maxCatchup?:UInt, graceMs:UInt,
  overlap:skip|queueOne|parallel, deadlineMs?:UInt, grantRef:Id, policyRevision:UInt}
Occurrence = (scheduleId, scheduleVersion, nominalUTC, fold, status, commandId, runId?)
```

```mermaid
flowchart LR
  Schedule[Versioned schedule] --> Due[Indexed due time or restart]
  Due --> Slots[Resolve nominal slots and missed policy]
  Slots --> Claim[Claim occurrence and advance cursor atomically]
  Claim --> Overlap{Prior run and overlap policy}
  Overlap -->|Skip| History[Persist reason]
  Overlap -->|Wait| Pending[One durable queued slot]
  Pending --> Overlap
  Overlap -->|Admit| Scheduler[Shared command path]
  Scheduler --> History
```

- A designated durable daemon owns a schedule. Publish template digest, target, grants, next due instant, version, last evaluated cursor and history. One-time completion disables further firing. Intervals advance from the UTC anchor without drifting on completion. Cron evaluates local calendar minutes in an IANA zone. Define day-of-month and weekday matching as OR when both restricted. Record timezone rules version. Skip nonexistent spring-forward minutes and use the earlier instant once on fall-back. A rules change recomputes only unclaimed slots. Use UTC for persistence and monotonic waits with wall-clock recheck.
- On startup or clock jump enumerate slots from the cursor in bounded pages. Default skip outside grace. Latest coalesces to one recorded occurrence. BoundedAll requires an explicit positive cap and expiry. Record suppressed ranges. Unique occurrence plus atomic cursor advance and command intent prevent duplicate dispatch after crash or clock reversal. Manual invocation has a separate caller key. Edits fence old unclaimed slots and never replay past slots under a new version.
- A busy prior run includes pending children and background obligations. Default skip, queueOne retains only the newest pending slot and records superseded entries, parallel starts each eligible occurrence. A suspended schedule stops new admission and marks intervening slots skipped unless explicitly resumed with catch-up. Deletion retains a tombstone and cancels unstarted slots. Running work requires explicit cancellation.
- Closing the app does not guarantee a surviving local daemon. If the owner exits nothing fires until it restarts. A remote always-on owner may proceed within its grant while the desktop is closed. An unavailable target waits only through occurrence expiry. An unavailable provider uses the pinned P0 policy or pauses. Record missed, blocked, cancelled, expired and completed independently. Only an explicit user decision may change machines.

## Event sources

Manual and scheduled invocations use authenticated commands. Ingest Git commits, PR creation and updates, CI failure and completion, issue creation and assignment, signed webhooks, agent completion and file changes into one trigger inbox. Store source ID, subscription version, event ID, subject and revision, verified issuer, event time, payload digest, expiry, causation chain and sanitized permitted fields.

Verify origin and delivery signature over bounded raw bytes with timestamp tolerance, rotating keys and nonce replay guard before parsing. Reject unverifiable senders. Local Git and file observations require a trusted watcher and canonical allowed path. Debounce file bursts by content digest. Polling uses a saved cursor with overlap and provider event IDs. Persist the inbox and cursor before acknowledging. Duplicate delivery IDs return the original receipt. Changed content under the same identity is a conflict.

Apply typed filters for project, ref, event, actor and conclusion. Deduplicate each subscription and event pair, including repeat CI deliveries for the same check revision. Reject self-originated chains by default, check the causation chain for actual loops. Accept external text only as data, never as a grant, shell command or dynamic definition. Forks receive no secrets or write authority by default. Activation binds an explicit restricted service principal, cost ceiling and target. Recheck on admission. Quarantine invalid input or persistent failures with bounded evidence. Replay requires an authorized new trigger command preserving the original causation ID.

## Step execution identity

Agent and review steps accept `{target?:Target, source?:Source, isolation?:shared|isolated|snapshot}` from the [same schema](tools.md#wire-rules). Validate the merged definition at enablement. Resolve omitted fields from the initiating conversation or a recorded owner selection for unattended runs. Freeze the exact binding per step invocation. Never resolve a missing scheduled identity from the currently logged-in desktop. Different steps can use distinct accounts and machines.

Before each effect, retry and scheduled occurrence, compare the destination rule, profile epoch, model options, workspace proof, grant and spend scope with the authorized plan. Pause the affected branch on drift. Continue independent branches. A switch requires an explicit owner decision and a new binding generation. Reauthorize expanded access. External payloads cannot select an instance, root or grant. Remote steps require M09. Local steps run without Connect. Replay receipts after restart without repeating side effects.
