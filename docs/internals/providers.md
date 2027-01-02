# Harness and account boundaries

An agent kind selects an adapter. A model belongs to that adapter. The [local registry](../../apps/daemon/src/agents/InstanceRegistry.ts) keeps the native CLI subscription and a stored API key per adapter. Add account creates a named subscription with a daemon-generated ID and a private directory under `provider-profiles`. Codex uses a separate CODEX_HOME and file credential store. Claude uses CLAUDE_CONFIG_DIR. Sign in separately. Never copy default credentials. Verify native credential separation on each platform with two actual logins before relying on concurrent accounts.

## Provider settings and dispatch

[Registry RPCs](../../packages/contracts/src/ProviderRegistry.ts) read machine defaults with a null project ID. A project rule can inherit, enable or disable a route. A configured administrator allowlist always wins. Project preference applies to new conversations without an explicit selection. Settings lists named subscriptions alongside the current built-in route. Switching that mode does not transfer a project override to the other route.

The daemon writes `providerRegistry.v2` in SQLite settings. Updates compare the expected registry revision inside a write transaction. On a conflict reload before editing. Enablement grants neither login nor workspace access. The desktop discovery RPC returns the registry and adapter inventory. The agent tool filters this inventory to enabled current routes and omits account names. API mode checks local key presence and CLI availability. Discovery cannot establish paid model access.

[SessionService](../../apps/daemon/src/sessions/SessionService.ts) records the route and credential generation on creation and provider change. Check these again before sending queued work. A successful Octopus login or key change advances the corresponding generation. The next message of a chat with a stale binding moves the chat to the current sign-in and resumes the native conversation, since the CLI keeps it in the account's folder. A chat that is still working refuses the message until its turn ends. A paused chat with a stale binding does not continue by itself. A message from another agent of the team does not move a chat onto an account that pays per use, and a lead cannot retry a helper onto one. Discovery and subscription startup compare a digest of the reported account label with the binding for that generation. A changed label advances the generation too, so chats move the same way. An absent or unchanged label cannot prove identity. Recheck after external CLI changes.

## Signing in and out

`startAgentLogin` runs the agent's own sign-in. Claude takes a method: `claudeai` (the default), `console` or `sso`, passed on as `claude auth login --<method>`. Codex offers only its browser sign-in and refuses a method. [ClaudeAdapter](../../apps/daemon/src/agents/claude/ClaudeAdapter.ts) shows only an https authorize link on claude.ai, claude.com or anthropic.com.

A Console sign-in stores an API key that claude manages itself. `claude auth status --json` reports it as `authMethod: "api_key"` with `apiKeySource: "/login managed key"`. This is checked with claude 2.1.358, a temporary config directory and a made-up key. Any other source, such as `ANTHROPIC_API_KEY` or `apiKeyHelper`, is not claude's own sign-in. The account stays on the subscription route, since claude owns the login, and its availability carries `payPerUse`. It has no plan, no usage windows and never pauses for a usage limit. Interactive claude can also sign in to Console without an API key. Its status is `oauth_token`, the same as a setup token, so Octopus cannot mark that one as pay per use.

`signOutAgent` signs one account out with `claude auth logout` or the app-server's `account/logout`. Only the desktop RPC offers it. Never add it to the [agent tools](../../apps/daemon/src/agents/TaskTools.ts).

- It refuses while a turn runs on the account, unless the caller sets `stopRunning`. New turns on the account are refused until it ends.
- It drops the account's waiting sign-in and closes its idle agents. Chats and history stay, and continue after the next sign-in.
- It reads the login again afterwards. The generation advances only when the login is gone. A failed sign-out is reported even then.
- It never touches a stored API key, or a key the user gave Codex itself.
- `watchAgentLogins` reports it with `action: "signOut"`, so clients refresh.

Sign-in codes, links and CLI output never go to logs or into errors, because errors are logged.

Claude model discovery initializes the SDK without sending a prompt. Codex queries app-server. Validate model IDs and explicit effort against the selected catalog before execution. Account discovery does not exercise a paid key. Display provider-reported usage windows and reset times when present. Claude may only report limits during a turn. Missing data means unknown.

## Usage limits

Each adapter sets `limit` on a failed turn from structured signals only, never from the wording of a reply.

- Codex: `codexErrorInfo` is `usageLimitExceeded` on a subscription. An API key never pauses, because Codex may give a spent quota the same error.
- Claude: the assistant message's `rate_limit` error together with a `rejected` window that has not reset. Without such a window it is an ordinary failure. An account that pays per use has no windows.

The reset is the latest one among the [windows that still refuse work](../../apps/daemon/src/agents/closedWindows.ts), or null when the provider gave none. Overload, login, network and spending errors stay ordinary failures. Both adapters are tested against the documented shape. A live limit and its reset are unverified.

## Where protocol differences belong

Begin with [AgentAdapter](../../apps/daemon/src/agents/AgentAdapter.ts), [session coordination](../../apps/daemon/src/agents/makeAgentSession.ts) and [normalized events](../../packages/contracts/src/AgentEvent.ts). Keep native identifiers under their provider session. A child event cannot close a parent turn just because its ID looks familiar.

- [CodexAdapter](../../apps/daemon/src/agents/codex/CodexAdapter.ts) speaks app-server. Check the [generated protocol version](../../apps/daemon/src/agents/codex/generated/CODEX_VERSION) before changing decoding. Tool definitions are passed as dynamic tools when a task invoker is present. Regeneration replaces generated files. Avoid unrelated protocol churn. Every thread sets `approvalsReviewer: "user"`, because a user config with `auto_review` let Codex approve its own edits in read-only mode (seen live with Codex CLI 0.180.0).
- [ClaudeAdapter](../../apps/daemon/src/agents/claude/ClaudeAdapter.ts) enables partial SDK messages. Inspect [content block decoding](../../apps/daemon/src/agents/claude/claudeMessages.ts) when a final message duplicates text. The [SDK MCP server](../../apps/daemon/src/agents/claude/taskServer.ts) exposes the same [task definitions](../../apps/daemon/src/agents/TaskTools.ts) through a different transport.

Trace a request from registration through validation, the service action and the provider-facing result. A policy rejection must reach the provider as a failure. A schema shared by two adapters requires checking both transports. A successful tool listing proves neither execution nor correct failure reporting.

## Switching and resuming

[SessionService](../../apps/daemon/src/sessions/SessionService.ts) distinguishes these operations.

| Operation                                | What to preserve                                                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Update a model on the same agent         | Check the expected agent and supported mode. A live runtime can reject new settings. Do not show rejected settings as saved.                                                                                       |
| Switch an ordinary chat to another agent | Wait for idle with no outstanding work. The Octopus session survives. The old native ID is cleared, mode is re-evaluated and the next runtime can receive bounded prior text.                                      |
| Switch a task session                    | The service rejects an in-place provider change even when idle. Use the explicit [handoff path](tasks.md) for a terminal task.                                                                                     |
| Fork                                     | The new conversation copies selected user and completed assistant messages. The fork clears user-message attachments and assigns new user item IDs. A fork does not grant access to the original provider process. |

The prior text holds the recent messages, and the end of the latest commands' output in the space they leave.
`context.handedOff` records the change in the chat, stored together with the first message the new agent gets.
`workedBy` on the session is who got the last message, so trying several agents adds one line.
An agent gets the prior text with the first message that reaches it, and its native ID is only stored once it worked, so a message that failed or was cancelled does not lose the conversation.

A bounded prior conversation is not a model-aware context guarantee. Inspect `priorConversation` and the actual outgoing input when diagnosing missing constraints. A portable task handoff builds its own context separately.

## Trust and credentials

Subscription login and an explicitly stored API key have different ownership. A keychain denial is not an absent key. Preserve the user's selected billing mode across restart. Invalidate account-dependent model choices on credential changes. Check both the model picker and the receiving service when adding a capability.

Re-evaluate project trust and fork state when opening a runtime. Project settings can execute hooks. Never auto-answer a request to imitate a permission mode. Exercise early Stop, exit while a request is open, late output and a failed resume. [Replay](testing.md) can verify the consumer. Live provider claims require an authorized run on the named version.

## Repository instructions

[CLAUDE.md](../../CLAUDE.md) imports [AGENTS.md](../../AGENTS.md). The Claude skills directory links to the [same skills](../../.agents/skills). CodexAdapter looks up enabled skills for the working directory and supplies matching named skills as input items. ClaudeAdapter limits settings sources for untrusted projects. Check discovery in the actual checkout before assuming a skill loaded. Do not bypass trust. Updating instructions gives future runs better context without changing model weights.

## Subscription labels and CLI maintenance

Codex supplies `planType` through account/read. Claude supplies `subscriptionType` through auth status. Show the reported label only on the subscription route. Do not infer quota, billing authorization or model access from the label. Existing API key storage stays separate.

Opening machine provider settings checks the configured binaries and release sources through [ProviderMaintenance](../../apps/daemon/src/agents/ProviderMaintenance.ts). Codex accepts releases at or above its generated protocol minimum. Native Claude uses its configured stable or latest channel. Package installs use the npm latest tag. Checks can fail offline without blocking ordinary development.

An explicit update rechecks the installed version, refuses an in-use provider and verifies the installed version afterwards. The daemon chooses the command. Only a recognized npm global prefix or native Claude installation gets an update action. Other installs need their original installer. The guard covers this daemon's sessions, including idle provider processes. It cannot detect every other application using the same CLI.
