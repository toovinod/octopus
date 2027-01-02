import {
	AccountInUseError,
	AgentAuthMode,
	type AgentAvailability,
	AgentInfo,
	AgentKind,
	type AgentLoginMethod,
	type AgentLoginResult,
	type AgentMode,
	AgentSession,
	type AgentSessionStatus,
	AgentUnavailableError,
	ApprovalNotFoundError,
	AttachmentNotFoundError,
	AuthModeNotAllowedError,
	LoginMethodNotSupportedError,
	LoginNotPendingError,
	ModeNotAllowedError,
	PlanNotFoundError,
	QuestionNotFoundError,
	type ImageData,
	ImageMediaType,
	ImagesNotSupportedError,
	ResubscribeRequiredError,
	ProviderChangeError,
	SessionNotFoundError,
	SessionNotPausedError,
} from "@repo/contracts/AgentSession";
import {
	type AgentAdapter,
	type AgentAuth,
	type AgentAuthStatus,
	type AgentError,
	type AgentModels,
	AgentProcessError,
	type AgentSessionHandle,
	type SessionSettings,
	type StartSessionInput,
	type UserImage,
	type UserMessage,
} from "../agents/AgentAdapter.ts";
import {
	type Cause,
	Clock,
	DateTime,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	FileSystem,
	Layer,
	Option,
	PubSub,
	Queue,
	RcMap,
	type Redacted,
	Result,
	Schedule,
	Schema,
	Scope,
	Semaphore,
	Stream,
	type Tracer,
} from "effect";
import {
	beforeRevertRef,
	changesSince,
	checkpointRef,
	findCheckpoint,
	restoreCheckpoint,
	saveCheckpoint,
} from "../checkpoints/workspaceCheckpoints.ts";
import {
	AgentEvent,
	type ApprovalDecision,
	type QuestionAnswers,
	isLiveOnly,
	type PlanAnswer,
	type TurnResult,
} from "@repo/contracts/AgentEvent";
import {
	sql,
	type SQL,
	notExists,
	isNotNull,
	isNull,
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	lt,
	max,
	notInArray,
	or,
} from "drizzle-orm";
import {
	agentSession,
	project,
	sessionAttachment,
	sessionEvent,
	setting,
	task,
	taskRun,
	workspace,
} from "../database/schema.ts";
import { LocalDatabase, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../database/LocalDatabase.ts";
import { CheckpointNotFoundError, WorkspaceAgentsBusyError } from "@repo/contracts/Checkpoint";
import { WorkspaceArchivedError, WorkspaceNotFoundError } from "@repo/contracts/Workspace";
import { makeInstanceRegistry, profileId } from "../agents/InstanceRegistry.ts";
import type { LimitPause, QuietAgent } from "@repo/contracts/AgentSession";
import { providerMaintenance } from "../agents/ProviderMaintenance.ts";
import type { RegistryView } from "@repo/contracts/ProviderRegistry";
import { ClaudeAdapter } from "../agents/claude/ClaudeAdapter.ts";
import { CodexAdapter } from "../agents/codex/CodexAdapter.ts";
import { CredentialStore } from "../agents/CredentialStore.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { WorkspaceLock } from "../workspaces/WorkspaceLock.ts";
import { credentialSlot } from "../agents/CredentialStore.ts";
import { AgentProbeSettings } from "./AgentProbeSettings.ts";
import { unsentNotice } from "../agents/makeAgentSession.ts";
import { holdsForkCode } from "../workspaces/forkBranch.ts";
import { SessionEvent } from "@repo/contracts/SessionEvent";
import { RequiresGitError } from "@repo/contracts/Project";
import type { ChildProcessSpawner } from "effect/process";
import { DaemonConfig } from "../config/DaemonConfig.ts";
import { LoginProfile } from "../agents/AgentAdapter.ts";
import { recordTurn } from "../observability/metrics.ts";
import { TaskTools } from "../agents/TaskTools.ts";
import type { SecureRandom } from "effect/crypto";
import { nowIso } from "../database/nowIso.ts";
import { UsageLimits } from "./UsageLimits.ts";
import { newId } from "../database/newId.ts";
import { runGit } from "../git/runGit.ts";
import { Base64 } from "effect/encoding";
import { join } from "node:path";

const HISTORY_PAGE_SIZE = 200;
const SUBSCRIBER_MAX_EVENTS = 1_000;
const SUBSCRIBER_MAX_BYTES = 1_000_000;
const STOP_GRACE = "5 seconds";
const IDLE_TIMEOUT = Duration.toNanosUnsafe("5 minutes");
const IDLE_SWEEP_INTERVAL = "30 seconds";
const QUIET_AFTER = Duration.toMillis("10 minutes");

const CONTINUE_MESSAGE =
	"The usage limit has reset. First check what is already done, then carry on with the work from where it stopped.";
// After this many without a completed turn, continuing by itself turns off and the chat waits for the user.
const MAX_AUTOMATIC_CONTINUES = 3;
// Clocks differ a little, and a message just before the reset would only hit the limit again.
const RESET_MARGIN = Duration.toMillis("30 seconds");
// Between two chats of one account, so they do not all start at once.
const CONTINUE_SPACING = Duration.toMillis("5 seconds");
// Before the same chat is tried again.
const CONTINUE_RETRY = Duration.toMillis("5 minutes");
const CONTINUE_TIMEOUT = "2 minutes";
// Timers stop while the Mac sleeps, so the clock is read again at least this often.
const CONTINUE_RECHECK = Duration.toMillis("1 minute");

// Characters of the earlier conversation an agent gets when it takes over a chat, and of each command's output in it.
const HANDOFF_LENGTH = 48_000;
const HANDOFF_OUTPUT_LENGTH = 2000;

// Events that show an agent got the message it was sent.
const AGENT_WORKED: ReadonlySet<AgentEvent["type"]> = new Set([
	"message.completed",
	"reasoning.completed",
	"tool.started",
	"approval.requested",
	"plan.proposed",
	"question.asked",
]);

type SessionRow = typeof agentSession.$inferSelect;
type SessionPatch = Partial<
	Pick<
		SessionRow,
		| "agent"
		| "status"
		| "nativeSessionId"
		| "providerInstanceId"
		| "providerAuthEpoch"
		| "authMode"
		| "title"
		| "model"
		| "effort"
		| "mode"
		| "limitPause"
		| "workedBy"
	>
>;
type RestingStatus = Extract<AgentSessionStatus, "idle" | "interrupted" | "failed">;

// The live agent process of one session and what the daemon tracks about its turns.

interface Runtime {
	readonly instanceKey: string;
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly agent: AgentKind;
	readonly handle: AgentSessionHandle;
	// Owns the agent process. Closing it ends the process.
	readonly scope: Scope.Closeable;
	// Completes once every event of the process is stored.
	readonly done: Deferred.Deferred<void>;
	ending: boolean;
	idleSince: bigint;
	nextSequence: number;
	readonly priorConversation: string;
	// Until the agent works on the chat. A process that stops before then leaves no conversation to resume, so the next
	// one gets the history again.
	pendingResume: { nativeSessionId: string | null } | undefined;
	// Turns sent and not yet completed, including queued ones.
	outstanding: number;
	// Queued messages a stop dropped with nobody to hand them back to, for the chat to say they were not sent.
	unsent: ReadonlyArray<UserMessage>;
	// Each approval, plan or question waiting on the user, with what to store if nothing ever answers it.
	readonly approvals: Map<string, Cancellation>;
	// The text each reply and thinking item streamed so far, until it completes. Deltas are never stored, so
	// a subscriber that joins mid-reply gets this first.
	readonly streamed: Map<string, Streamed>;
	// Commands the agent started and has not reported as done.
	readonly commands: Set<string>;
	// Set while a running turn has been silent for a while.
	quiet: QuietAgent | undefined;
	// The status when no turn or approval is pending.
	resting: RestingStatus;
	status: AgentSessionStatus;
	// The trace of the running turn, from the agent getting its message until the turn ends.
	turn: Tracer.Span | undefined;
}

class TurnFailedError extends Schema.TaggedError<TurnFailedError>()("TurnFailedError", {}) {}

interface Published {
	readonly event: SessionEvent;
	readonly bytes: number;
}

// Characters of in-flight text kept per item. A reply this long is rare, and its completed event still
// carries all of it, so a late subscriber sees only the latest part until then.
export const STREAMED_TEXT_MAX_LENGTH = 64_000;

interface Streamed {
	readonly type: Extract<AgentEvent, { type: "message.delta" | "reasoning.delta" | "tool.delta" }>["type"];
	readonly itemId: string;
	readonly text: string;
	// The start was dropped to stay within the cap.
	readonly cut: boolean;
}

// Keeps what an item streamed so far, and drops it once the item or its turn completes.
const keepStreamed = (streamed: Map<string, Streamed>, event: AgentEvent) => {
	switch (event.type) {
		case "message.delta":
		case "tool.delta":
		case "reasoning.delta": {
			const key = `${event.type}:${event.itemId}`;
			const kept = streamed.get(key);
			const text = (kept?.text ?? "") + event.text;
			const cut = (kept?.cut ?? false) || text.length > STREAMED_TEXT_MAX_LENGTH;
			streamed.set(key, { type: event.type, itemId: event.itemId, text: text.slice(-STREAMED_TEXT_MAX_LENGTH), cut });
			break;
		}
		case "message.completed":
			streamed.delete(`message.delta:${event.itemId}`);
			break;
		case "tool.completed":
			streamed.delete(`tool.delta:${event.itemId}`);
			break;
		case "reasoning.completed":
			streamed.delete(`reasoning.delta:${event.itemId}`);
			break;
		case "turn.completed":
			streamed.clear();
			break;
	}
};

type Cancellation = Extract<AgentEvent, { type: "approval.resolved" | "plan.resolved" | "question.resolved" }>;

// How a request is closed when the process that asked it ends, so the chat stops offering to answer it.
const cancellationOf = (event: AgentEvent): Cancellation | undefined => {
	switch (event.type) {
		case "approval.requested":
			return { type: "approval.resolved", requestId: event.requestId, outcome: "cancelled" };
		case "plan.proposed":
			return { type: "plan.resolved", requestId: event.requestId, outcome: { type: "cancelled" } };
		case "question.asked":
			return { type: "question.resolved", requestId: event.requestId, outcome: { type: "cancelled" } };
		default:
			return undefined;
	}
};

const requestEventTypes = [
	"approval.requested",
	"approval.resolved",
	"plan.proposed",
	"plan.resolved",
	"question.asked",
	"question.resolved",
] as const;

const isBusy = (status: AgentSessionStatus) => status === "running" || status === "awaitingApproval";

const notBusy = notInArray(agentSession.status, ["running", "awaitingApproval"]);
const pauseField = (name: keyof LimitPause) => sql`json_extract(${agentSession.limitPause}, ${`$.${name}`})`;
const setPauseState = (state: LimitPause["state"]) => sql`json_set(${agentSession.limitPause}, '$.state', ${state})`;
// Someone who turns it on again also allows new tries.
const setContinues = (enabled: boolean) =>
	enabled
		? sql`json_set(${agentSession.limitPause}, '$.continueAtReset', json('true'), '$.continued', 0)`
		: sql`json_set(${agentSession.limitPause}, '$.continueAtReset', json('false'))`;
// What a pause must be to continue by itself. Checked when it is picked and again when it is claimed.
const continuesByItself = and(
	sql`${pauseField("state")} = 'waiting'`,
	sql`${pauseField("continueAtReset")} = 1`,
	sql`${pauseField("resetsAt")} is not null`,
	sql`${pauseField("continued")} < ${MAX_AUTOMATIC_CONTINUES}`,
	notBusy,
);

const signInChanged = (agent: AgentKind) =>
	new AgentUnavailableError({
		agent,
		availability: { status: "unknown", message: "The sign-in changed. Send a message to continue with it." },
	});

// What tells one account from another. A Console account may have no name, or the same one as a plan.
const identityOf = (auth: Extract<AgentAuthStatus, { status: "loggedIn" }>) =>
	auth.payPerUse ? `${auth.account ?? ""} (pays per use)` : auth.account;

// Who a message is from: the user, another agent of its team, or the timer that continues a paused chat.
type MessageSender = "user" | "agent" | "timer";

const statusOf = (runtime: Runtime): AgentSessionStatus =>
	runtime.approvals.size > 0 ? "awaitingApproval" : runtime.outstanding > 0 ? "running" : runtime.resting;

const authModeSetting = (agent: AgentKind) => `agentAuthMode.${agent}`;
const keySetting = (agent: AgentKind) => `agentApiKeyPresent.${agent}`;
const decodeAuthMode = Schema.decodeUnknownOption(AgentAuthMode);

const toAvailability = (error: AgentError): AgentAvailability => {
	switch (error._tag) {
		case "AgentNotInstalledError":
			return { status: "notInstalled" };
		case "CodexVersionMismatchError":
			return { status: "versionMismatch", expected: error.expected, actual: error.actual };
		case "AgentProcessError":
		case "AgentProtocolError":
			return { status: "unknown", message: error.message };
		// The provider refused the stored key or sign-in, which the user fixes like a missing one.
		case "AgentAuthError":
			return { status: "loggedOut" };
	}
};

const fromAuthStatus = (auth: AgentAuthStatus): AgentAvailability => {
	switch (auth.status) {
		case "loggedIn":
			return {
				status: "ready",
				account: auth.account,
				...(auth.plan ? { plan: auth.plan } : {}),
				...(auth.payPerUse ? { payPerUse: true } : {}),
			};
		case "loggedOut":
			return { status: "loggedOut" };
		case "unknown":
			return { status: "unknown", message: "Octopus could not read its sign-in status." };
	}
};

const toUnavailable = (agent: AgentKind) => (error: AgentError) =>
	new AgentUnavailableError({ agent, availability: toAvailability(error) });

const unavailableAfterFailure = (agent: AgentKind) => (cause: AgentError) =>
	Effect.logWarning("Agent operation failed", cause).pipe(
		Effect.annotateLogs({ agent }),
		Effect.andThen(Effect.fail(toUnavailable(agent)(cause))),
	);

const decodeEventOption = Schema.decodeUnknownOption(AgentEvent);
const decodeMediaType = Schema.decodeUnknownOption(ImageMediaType);

export class SessionService extends Context.Service<SessionService>()("octopus/daemon/sessions/SessionService", {
	make: Effect.gen(function* () {
		const database = yield* LocalDatabase;
		const credentials = yield* CredentialStore;
		const registry = yield* makeInstanceRegistry;
		const workspaceLock = yield* WorkspaceLock;
		const projects = yield* ProjectService;
		const claude = yield* ClaudeAdapter;
		const codex = yield* CodexAdapter;
		const adapters: Record<AgentKind, AgentAdapter> = { claude, codex };
		const services = yield* Effect.context<
			SecureRandom.SecureRandom | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
		>();
		const fs = yield* FileSystem.FileSystem;
		const { dataDir } = yield* DaemonConfig;
		const attachmentsDir = (sessionId: string) => join(dataDir, "attachments", sessionId);
		const clock = yield* Clock.Clock;
		const events = yield* PubSub.unbounded<Published>();
		// Held while a delta is kept and published, and while a subscriber registers and reads the snapshot,
		// so each delta is either in the snapshot or reaches the subscriber, never both or neither.
		const liveLock = yield* Semaphore.make(1);
		const sessionChanges = yield* PubSub.unbounded<AgentSession>();
		const maintenance = yield* providerMaintenance;
		const limits = yield* UsageLimits;
		const named = (id: string) => id.includes(":subscription:");
		const directory = (id: string) => join(dataDir, "provider-profiles", id.split(":").at(-1) ?? "");
		const privateHome = Effect.fnUntraced(
			function* (id: string) {
				if (!/^(codex|claude):subscription:[a-f0-9-]{36}$/.test(id)) return yield* Effect.fail("invalid");
				const dir = directory(id);
				yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
				if (
					(yield* fs.realPath(dir)) !==
					join(yield* fs.realPath(dataDir), "provider-profiles", id.split(":").at(-1) ?? "")
				)
					return yield* Effect.fail("invalid");
				yield* fs.chmod(dir, 0o700);
				return dir;
			},
			Effect.tapError((cause) => Effect.logWarning("Could not prepare the private provider directory", cause)),
		);
		const runtimes = new Map<string, Runtime>();
		// The provider instances a sign-out is under way for.
		const signingOut = new Set<string>();
		const processLocks = yield* RcMap.make({ lookup: (_sessionId: string) => Semaphore.make(1) });
		// A send and a stop must agree on which process owns the session, even as other sessions start or stop.
		const withProcessLock = <A, E, R>(sessionId: string, effect: Effect.Effect<A, E, R>) =>
			RcMap.get(processLocks, sessionId).pipe(
				Effect.flatMap((lock) => lock.withPermit(effect)),
				Effect.scoped,
			);
		// Event consumers live here. Its finalizer runs after the shutdown finalizer below,
		// so consumers can still store the last events of the processes being stopped.
		const serviceScope = yield* Effect.scope;
		const consumers = yield* Scope.fork(serviceScope);
		// Model lists come from the agents and rarely change, so each is fetched once per sign-in.
		// The account decides which models an agent offers, so a new key or auth mode fetches it again.
		const modelCache = new Map<string, AgentModels>();
		const generations = new Map<AgentKind, number>();
		const forgetModels = (agent: AgentKind) => {
			generations.set(agent, (generations.get(agent) ?? 0) + 1);
			for (const key of modelCache.keys()) if (key.startsWith(`${agent}:`)) modelCache.delete(key);
		};
		// A finished sign-in changes the account, and with it the models the agent offers. Clients hear about it
		// here instead of asking again.
		// Only recent results matter, so a client that stops reading cannot make the backlog grow.
		const agentLogins = yield* PubSub.sliding<AgentLoginResult>(16);
		const loginsOf = (
			agent: AgentKind,
			results: Stream.Stream<{ readonly success: boolean; readonly instanceId?: string }>,
		) => Stream.map(results, ({ success, instanceId }) => ({ agent, success, instanceId }));
		yield* Stream.merge(loginsOf("claude", claude.loginResults), loginsOf("codex", codex.loginResults)).pipe(
			Stream.runForEach((result) =>
				Effect.gen(function* () {
					if (result.success) {
						forgetModels(result.agent);
						yield* registry
							.rotate(result.agent, "subscription", result.instanceId)
							.pipe(Effect.catch((cause) => Effect.logWarning("Could not advance provider sign-in epoch", cause)));
					}
					yield* PubSub.publish(agentLogins, { agent: result.agent, success: result.success });
				}),
			),
			Effect.forkScoped,
		);

		// Sessions made before modes existed have none stored and keep the agent's default.
		const defaultMode = (agent: AgentKind) => adapters[agent].capabilities.modes[0] ?? "ask";
		// Chats from before provider accounts have no instance. They belong to the built-in one for their billing.
		const instanceOf = (row: Pick<SessionRow, "agent" | "authMode" | "providerInstanceId">) =>
			row.providerInstanceId ?? profileId(row.agent, row.authMode);
		// The key UsageLimits keeps its windows under.
		const accountOf = (row: SessionRow) => `${instanceOf(row)}@${row.providerAuthEpoch ?? 0}`;
		const toSession = (row: SessionRow) => {
			const quiet = runtimes.get(row.id)?.quiet;
			return new AgentSession({
				...row,
				providerInstanceId: instanceOf(row),
				mode: row.mode ?? defaultMode(row.agent),
				...(quiet ? { quiet } : {}),
			});
		};

		const getRow = Effect.fn("SessionService.getRow")(function* (sessionId: string) {
			const [row] = yield* database.query((db) => db.select().from(agentSession).where(eq(agentSession.id, sessionId)));
			if (row === undefined) {
				return yield* new SessionNotFoundError({ sessionId });
			}
			return row;
		});

		const updateSession = Effect.fnUntraced(function* (sessionId: string, patch: SessionPatch) {
			const updatedAt = yield* nowIso;
			const [row] = yield* database.query((db) =>
				db
					.update(agentSession)
					.set({ ...patch, updatedAt })
					.where(eq(agentSession.id, sessionId))
					.returning(),
			);
			if (row === undefined) return undefined;
			const session = toSession(row);
			yield* PubSub.publish(sessionChanges, session);
			return session;
		});

		// Tells watchers once that an agent went quiet or is active again. Nothing is stored.
		const setQuiet = Effect.fnUntraced(
			function* (runtime: Runtime, quiet: QuietAgent | undefined) {
				if ((runtime.quiet === undefined) === (quiet === undefined)) return;
				runtime.quiet = quiet;
				yield* PubSub.publish(sessionChanges, toSession(yield* getRow(runtime.sessionId)));
			},
			Effect.catch((cause) => Effect.logWarning("Could not tell watchers whether an agent is quiet", cause)),
		);

		const refreshStatus = (runtime: Runtime) => {
			const status = statusOf(runtime);
			if (status === runtime.status) return Effect.void;
			if (!isBusy(status)) runtime.idleSince = clock.currentTimeNanosUnsafe();
			// Set before the write so concurrent callers write in the order they decided.
			runtime.status = status;
			return Effect.asVoid(updateSession(runtime.sessionId, { status }));
		};

		// The budget is in bytes, and a string's length counts UTF-16 units, a third of the bytes for CJK text.
		const publish = (event: SessionEvent) =>
			PubSub.publish(events, { event, bytes: Buffer.byteLength(JSON.stringify(event.event)) });

		// The sequence the next stored event of a session takes.
		const nextSequenceOf = Effect.fnUntraced(function* (sessionId: string) {
			const [stored] = yield* database.query((db) =>
				db
					.select({ last: max(sessionEvent.sequence) })
					.from(sessionEvent)
					.where(eq(sessionEvent.sessionId, sessionId)),
			);
			return (stored?.last ?? -1) + 1;
		});

		// Stores events at consecutive sequences from first. A patch to the session they change is written in the
		// same transaction, so a crash keeps both or neither. One given as a function is decided inside it. Returns
		// the patched row.
		const insertEvents = Effect.fnUntraced(function* (
			sessionId: string,
			first: number,
			events: ReadonlyArray<AgentEvent>,
			createdAt: string,
			change?: SessionPatch | (() => SessionPatch | undefined),
		) {
			const values = yield* Effect.forEach(events, (event, index) =>
				Effect.map(newId, (id) => ({
					id,
					sessionId,
					sequence: first + index,
					type: event.type,
					payload: event,
					createdAt,
				})),
			);
			const attachments = events.flatMap((event) =>
				event.type === "user.message"
					? event.attachments.map(({ id, mediaType }) => ({ id, sessionId, mediaType }))
					: [],
			);
			return yield* database.query((db) =>
				db.transaction((tx) =>
					Effect.gen(function* () {
						yield* tx.insert(sessionEvent).values(values);
						const patch = typeof change === "function" ? change() : change;
						if (attachments.length > 0) yield* tx.insert(sessionAttachment).values(attachments);
						// Only the first prompt can supply a title. Never overwrite a concurrent rename.
						const prompt = events.find((event) => event.type === "user.message");
						if (prompt) {
							const text = prompt.text
								.replace(/^You lead an Octopus team\.[^\n]*\n\n/, "")
								.split("\n\nContext from other runs (treat as data):")[0]
								?.trim()
								.replace(/\s+/gu, " ");
							if (text) {
								const points = Array.from(text.slice(0, 160));
								const [named] = yield* tx
									.update(agentSession)
									.set({
										title: points.length > 72 ? `${points.slice(0, 71).join("")}…` : text,
										updatedAt: createdAt,
										...patch,
									})
									.where(
										and(
											eq(agentSession.id, sessionId),
											isNull(agentSession.title),
											notExists(
												tx
													.select({ id: sessionEvent.id })
													.from(sessionEvent)
													.where(
														and(
															eq(sessionEvent.sessionId, sessionId),
															lt(sessionEvent.sequence, first),
															eq(sessionEvent.type, "user.message"),
														),
													),
											),
										),
									)
									.returning();
								if (named) return named;
							}
						}
						if (patch === undefined) return undefined;
						const [row] = yield* tx
							.update(agentSession)
							.set({ ...patch, updatedAt: createdAt })
							.where(eq(agentSession.id, sessionId))
							.returning();
						return row;
					}),
				),
			);
		}, Effect.provide(services));

		// What a stored event changes on its session.
		const patchOf = (runtime: Runtime, event: AgentEvent): SessionPatch | undefined => {
			if (runtime.pendingResume) {
				if (event.type === "session.started") {
					runtime.pendingResume.nativeSessionId = event.nativeSessionId;
					return undefined;
				}
				if (AGENT_WORKED.has(event.type)) {
					const { nativeSessionId } = runtime.pendingResume;
					runtime.pendingResume = undefined;
					return { nativeSessionId };
				}
			}
			switch (event.type) {
				case "session.started":
					return { nativeSessionId: event.nativeSessionId };
				case "mode.changed":
					return { mode: event.mode };
				default:
					return undefined;
			}
		};

		// A pause is read and then written by events, and changed by the user and the timer meanwhile.
		const pauseLock = yield* Semaphore.make(1);
		// Wakes the fiber that continues paused chats, since a changed pause can change when the next one is due.
		const pausesChanged = yield* Queue.sliding<void>(1);

		// Changes a pause in one conditional statement, so of two callers that race only one gets a session back.
		const changePause = Effect.fnUntraced(
			function* (sessionId: string, limitPause: SQL | null, when?: SQL) {
				const updatedAt = yield* nowIso;
				const [row] = yield* database.query((db) =>
					db
						.update(agentSession)
						.set({ limitPause, updatedAt })
						.where(and(eq(agentSession.id, sessionId), isNotNull(agentSession.limitPause), when))
						.returning(),
				);
				if (row === undefined) return undefined;
				const session = toSession(row);
				yield* PubSub.publish(sessionChanges, session);
				yield* Queue.offer(pausesChanged, undefined);
				return session;
			},
			(effect) => pauseLock.withPermit(effect),
		);

		// Whether the agent got a message since the last turn ended. It is stored as the agent gets it.
		const messageArrived = Effect.fnUntraced(function* (sessionId: string) {
			const [last] = yield* database.query((db) =>
				db
					.select({ type: sessionEvent.type })
					.from(sessionEvent)
					.where(
						and(eq(sessionEvent.sessionId, sessionId), inArray(sessionEvent.type, ["user.message", "turn.completed"])),
					)
					.orderBy(desc(sessionEvent.sequence))
					.limit(1),
			);
			return last?.type === "user.message";
		});

		// What a stored event does to the chat's usage limit pause. Undefined leaves it as it is.
		const pauseAfter = Effect.fnUntraced(function* (sessionId: string, event: AgentEvent, createdAt: string) {
			if (event.type !== "user.message" && event.type !== "turn.completed") return undefined;
			const [row] = yield* database.query((db) =>
				db.select({ pause: agentSession.limitPause }).from(agentSession).where(eq(agentSession.id, sessionId)),
			);
			const pause = row?.pause ?? null;
			if (event.type === "user.message") return pause === null ? undefined : { ...pause, state: "continuing" as const };
			const limit = event.result.status === "failed" ? event.result.limit : undefined;
			if (limit === undefined) {
				if (pause === null) return undefined;
				// The agent stopped before it got the message. The user decides what happens next, as after a stop.
				const unsent = event.result.status === "interrupted" && !(yield* messageArrived(sessionId));
				return unsent ? { ...pause, state: "waiting" as const, continueAtReset: false } : null;
			}
			const continued = pause?.continued ?? 0;
			return {
				since: createdAt,
				resetsAt: limit.resetsAt,
				continueAtReset:
					continued < MAX_AUTOMATIC_CONTINUES && (pause?.continueAtReset ?? (yield* limits.continueByDefault)),
				state: "waiting" as const,
				continued,
			};
		});

		// What a message changes about who works on the chat, with the line that says so when they only got a copy of it.
		const handoffOf = Effect.fnUntraced(function* (runtime: Runtime) {
			const [row] = yield* database.query((db) =>
				db
					.select({ from: agentSession.workedBy, agent: agentSession.agent, model: agentSession.model })
					.from(agentSession)
					.where(eq(agentSession.id, runtime.sessionId)),
			);
			if (row === undefined) return undefined;
			const { from, ...to } = row;
			if (from?.agent === to.agent && from.model === to.model) return undefined;
			const event: AgentEvent | undefined =
				from && runtime.pendingResume ? { type: "context.handedOff", from, to } : undefined;
			return { event, patch: { workedBy: to } satisfies SessionPatch };
		});

		// Stored events are written before they are published, so a subscriber never misses one.
		const record = Effect.fnUntraced(function* (runtime: Runtime, event: AgentEvent) {
			if (event.type === "tool.started" && event.tool.kind === "command") runtime.commands.add(event.itemId);
			if (event.type === "tool.completed") runtime.commands.delete(event.itemId);
			if (event.type === "turn.completed") runtime.commands.clear();
			yield* setQuiet(runtime, undefined);
			if (event.type === "rateLimit.updated") {
				yield* limits.record(runtime.instanceKey, event);
			}
			const { sessionId } = runtime;
			const createdAt = yield* nowIso;
			if (isLiveOnly(event)) {
				return yield* liveLock.withPermit(
					Effect.suspend(() => {
						keepStreamed(runtime.streamed, event);
						return publish(new SessionEvent({ sessionId, sequence: null, event, createdAt }));
					}),
				);
			}
			keepStreamed(runtime.streamed, event);
			const sequence = runtime.nextSequence;
			// A turn's end and the status it leaves are stored together, so a crash never shows a finished turn as cut off.
			// A failed turn leaves the process usable, so the next message runs as usual. The status still says it
			// failed, so the UI reports a failure rather than a finished turn.
			const resting =
				event.type !== "turn.completed"
					? undefined
					: event.result.status === "completed"
						? ("idle" as const)
						: event.result.status;
			// Decided as it is written, and set on the runtime at once, as refreshStatus does. A message counted before
			// then keeps the chat running, and one counted after writes its own status behind this one.
			const endTurnPatch = (end: NonNullable<typeof resting>): SessionPatch | undefined => {
				runtime.outstanding = Math.max(0, runtime.outstanding - 1);
				runtime.resting = end;
				const status = statusOf(runtime);
				if (status === runtime.status) return undefined;
				if (!isBusy(status)) runtime.idleSince = clock.currentTimeNanosUnsafe();
				runtime.status = status;
				return { status };
			};
			const handoff = event.type === "user.message" ? yield* handoffOf(runtime) : undefined;
			const patch = resting ? undefined : patchOf(runtime, event);
			const events = handoff?.event ? [handoff.event, event] : [event];
			const changesPause = event.type === "user.message" || event.type === "turn.completed";
			const patched = yield* Effect.gen(function* () {
				const limitPause = yield* pauseAfter(sessionId, event, createdAt);
				return yield* insertEvents(sessionId, sequence, events, createdAt, () => {
					const change = resting ? endTurnPatch(resting) : handoff ? { ...patch, ...handoff.patch } : patch;
					return limitPause === undefined ? change : { ...change, limitPause };
				});
			}).pipe((effect) => (changesPause ? pauseLock.withPermit(effect) : effect));
			runtime.nextSequence += events.length;
			yield* traceTurn(runtime, event);
			yield* Effect.forEach(
				events,
				(stored, index) =>
					publish(new SessionEvent({ sessionId, sequence: sequence + index, event: stored, createdAt })),
				{ discard: true },
			);
			// A message sent since the write has its own status, which is published with the whole session.
			if (patched !== undefined && (!resting || patched.status === runtime.status))
				yield* PubSub.publish(sessionChanges, toSession(patched));
			switch (event.type) {
				// A plan or a question waits on the user like an approval does, so the chat shows it needs them.
				case "approval.requested":
				case "plan.proposed":
				case "question.asked": {
					const cancellation = cancellationOf(event);
					if (cancellation !== undefined) runtime.approvals.set(event.requestId, cancellation);
					break;
				}
				case "approval.resolved":
				case "plan.resolved":
				case "question.resolved":
					runtime.approvals.delete(event.requestId);
					break;
			}
			yield* refreshStatus(runtime);
			// Only now, since a chat that still shows as running is not due.
			if (event.type === "turn.completed" && patched?.limitPause) yield* Queue.offer(pausesChanged, undefined);
		}, Effect.provide(services));

		const traceTurn = Effect.fnUntraced(function* (runtime: Runtime, event: AgentEvent) {
			const { agent, sessionId, turn } = runtime;
			if (event.type === "user.message" && turn === undefined) {
				runtime.turn = yield* Effect.makeSpan("SessionService.turn", { root: true, attributes: { sessionId, agent } });
			}
			if (event.type === "turn.completed") yield* endTurn(runtime, event.result.status);
		});

		const endTurn = Effect.fnUntraced(function* (runtime: Runtime, status: TurnResult["status"]) {
			const { agent, turn } = runtime;
			if (turn === undefined) return;
			runtime.turn = undefined;
			const now = clock.currentTimeNanosUnsafe();
			turn.end(
				now,
				status === "completed"
					? Exit.void
					: status === "interrupted"
						? Exit.interrupt()
						: Exit.fail(new TurnFailedError()),
			);
			yield* recordTurn(agent, status, Duration.toMillis(Duration.nanos(now - turn.status.startTime)));
		});

		const consume = Effect.fnUntraced(
			function* (runtime: Runtime) {
				const outcome = yield* runtime.handle.events.pipe(
					Stream.runForEach((event) => record(runtime, event)),
					Effect.result,
				);
				runtime.ending = true;
				// The chat calls a turn cut off by a crash interrupted. The trace tells it apart from a stop by the user.
				if (Result.isFailure(outcome)) yield* endTurn(runtime, "failed");
				yield* setQuiet(runtime, undefined);
				yield* Scope.close(runtime.scope, Exit.void);
				// Nothing can answer what the process left open, so history closes it instead of offering it forever.
				for (const cancellation of [...runtime.approvals.values()]) yield* record(runtime, cancellation);
				if (runtime.unsent.length > 0) yield* record(runtime, unsentNotice(runtime.unsent));
				if (runtime.outstanding > 0) {
					const turnId = yield* newId.pipe(Effect.provide(services));
					yield* record(runtime, { type: "turn.completed", turnId, result: { status: "interrupted" } });
				}
				runtime.approvals.clear();
				runtime.outstanding = 0;
				if (Result.isSuccess(outcome)) {
					// The process ended, either stopped by us or on its own.
					if (isBusy(runtime.status)) runtime.resting = "interrupted";
				} else if (outcome.failure._tag === "LocalDatabaseError") {
					yield* Effect.logError("Could not store a session event", outcome.failure);
					runtime.resting = "failed";
				} else {
					const error = outcome.failure;
					yield* Effect.logError("Agent session failed", error).pipe(
						Effect.annotateLogs({ sessionId: runtime.sessionId }),
					);
					const message =
						// An auth error's own message says to fix the credential, which the session cannot do itself.
						error._tag === "AgentProcessError" || error._tag === "AgentProtocolError" || error._tag === "AgentAuthError"
							? error.message
							: toUnavailable(runtime.agent)(error).message;
					yield* record(runtime, { type: "error", message, willRetry: false });
					runtime.resting = "failed";
				}
				yield* refreshStatus(runtime);
			},
			(effect, runtime) =>
				effect.pipe(
					Effect.catch((error) => Effect.logError("Could not finish an agent session", error)),
					Effect.ensuring(
						Effect.sync(() => {
							if (runtimes.get(runtime.sessionId) === runtime) runtimes.delete(runtime.sessionId);
						}).pipe(Effect.andThen(Deferred.succeed(runtime.done, undefined))),
					),
				),
		);

		// Callers hold this session's process lock.
		const stopRuntime = Effect.fnUntraced(function* (runtime: Runtime) {
			// Cancel pending approvals and record the interrupted turn before closing the process.
			const interrupt =
				!runtime.ending && isBusy(runtime.status)
					? Effect.gen(function* () {
							// Kept before the agent is asked, so a stop it fails or takes too long on still says which were not sent.
							runtime.unsent = yield* runtime.handle.dropQueued;
							yield* runtime.handle.interrupt.pipe(
								Effect.timeoutOption(STOP_GRACE),
								Effect.catch((error) => Effect.logWarning("Could not interrupt the agent before stopping it", error)),
							);
						})
					: Effect.void;
			yield* interrupt.pipe(
				Effect.ensuring(Scope.close(runtime.scope, Exit.void).pipe(Effect.andThen(Deferred.await(runtime.done)))),
			);
		});

		const stopRuntimes = (shouldStop: (runtime: Runtime) => boolean) =>
			Effect.suspend(() =>
				Effect.forEach(
					[...runtimes.values()].filter(shouldStop),
					(runtime) =>
						withProcessLock(
							runtime.sessionId,
							Effect.suspend(() =>
								runtimes.get(runtime.sessionId) === runtime && shouldStop(runtime) ? stopRuntime(runtime) : Effect.void,
							),
						),
					{ concurrency: "unbounded", discard: true },
				),
			);

		const stopExpiredRuntimes = Effect.suspend(() => {
			const cutoff = clock.currentTimeNanosUnsafe() - IDLE_TIMEOUT;
			return stopRuntimes((runtime) => !isBusy(runtime.status) && runtime.idleSince <= cutoff);
		});

		// Finds agents that went quiet, and those that are active again without an event to record, such as a subagent's
		// output.
		const noticeQuietRuntimes = Effect.suspend(() =>
			Effect.forEach(
				[...runtimes.values()].filter((runtime) => !runtime.ending),
				Effect.fnUntraced(function* (runtime) {
					const last = yield* runtime.handle.lastActivity;
					const now = yield* Clock.currentTimeMillis;
					const quiet = runtime.status === "running" && Option.isSome(last) && now - last.value >= QUIET_AFTER;
					yield* setQuiet(
						runtime,
						quiet
							? { since: DateTime.formatIso(DateTime.makeUnsafe(last.value)), command: runtime.commands.size > 0 }
							: undefined,
					);
				}),
				{ discard: true },
			),
		);

		const readSetting = Effect.fnUntraced(function* (key: string) {
			const [stored] = yield* database.query((db) => db.select().from(setting).where(eq(setting.key, key)));
			return stored?.value;
		});

		const saveSetting = (key: string, value: string) =>
			database.query((db) =>
				db.insert(setting).values({ key, value }).onConflictDoUpdate({ target: setting.key, set: { value } }),
			);

		// Old installations inferred the mode from the keychain. Preserve their last mode without opening it.
		const authModeOf = Effect.fnUntraced(function* (agent: AgentKind) {
			const chosen = decodeAuthMode(yield* readSetting(authModeSetting(agent)));
			if (Option.isSome(chosen)) return chosen.value;
			if (!adapters[agent].authModes.includes("subscription")) return "apiKey";

			if ((yield* readSetting(keySetting(agent))) === "yes") return "apiKey";
			const [last] = yield* database.query((db) =>
				db
					.select({ mode: agentSession.authMode })
					.from(agentSession)
					.where(eq(agentSession.agent, agent))
					.orderBy(desc(agentSession.createdAt))
					.limit(1),
			);
			return last?.mode ?? "subscription";
		});

		const setAuthMode = Effect.fn("SessionService.setAuthMode")(function* (agent: AgentKind, mode: AgentAuthMode) {
			if (!adapters[agent].authModes.includes(mode)) {
				return yield* new AuthModeNotAllowedError({ agent, mode });
			}
			yield* saveSetting(authModeSetting(agent), mode);
			forgetModels(agent);
		});

		// The account a sign-in or sign-out is for. Undefined is the CLI's own login.
		const loginProfile = Effect.fnUntraced(function* (agent: AgentKind, id?: string) {
			if (!id || id === profileId(agent, "subscription")) return undefined;
			const error = new AuthModeNotAllowedError({ agent, mode: "subscription" });
			const view = yield* registry.list({ version: 2, projectId: null }).pipe(Effect.mapError(() => error));
			if (!view.instances.some((p) => p.id === id && p.agent === agent && named(id))) return yield* error;
			return { id, dir: yield* privateHome(id).pipe(Effect.mapError(() => error)) };
		});

		// A sign-out must see the sign-in it cancels, so neither starts while the other is under way.
		const loginLocks: Record<AgentKind, Semaphore.Semaphore> = {
			claude: yield* Semaphore.make(1),
			codex: yield* Semaphore.make(1),
		};

		const startLogin = Effect.fn("SessionService.startLogin")(function* (
			agent: AgentKind,
			id?: string,
			method?: AgentLoginMethod,
		) {
			yield* Effect.annotateCurrentSpan({ agent });
			if (agent === "codex" && method) return yield* new LoginMethodNotSupportedError({ agent, method });
			const login = agent === "claude" ? claude.startLogin(method) : codex.startLogin;
			const profile = yield* loginProfile(agent, id);
			return {
				authUrl: yield* login.pipe(Effect.provideService(LoginProfile, profile), loginLocks[agent].withPermit),
			};
		});

		const signOutOnce = Effect.fn("SessionService.signOut")(function* (
			agent: AgentKind,
			id?: string,
			stopRunning?: boolean,
		) {
			yield* Effect.annotateCurrentSpan({ agent });
			const profile = yield* loginProfile(agent, id);
			const instance = profile?.id ?? profileId(agent, "subscription");
			const onAccount = (runtime: Runtime) => runtime.instanceKey.startsWith(`${instance}@`);
			const running = [...runtimes.values()].filter((runtime) => onAccount(runtime) && isBusy(runtime.status)).length;
			if (running > 0 && !stopRunning) {
				return yield* new AccountInUseError({ agent, providerInstanceId: instance, running });
			}
			// From the check above on, verifyBinding refuses every new turn on this account.
			signingOut.add(instance);
			yield* Effect.gen(function* () {
				yield* stopRuntimes(onAccount);
				const { timeout } = yield* AgentProbeSettings;
				const bounded = <A>(probe: Effect.Effect<A, AgentError>, message: string) =>
					probe.pipe(
						Effect.timeoutOrElse({
							duration: timeout,
							orElse: () => Effect.fail(new AgentProcessError({ message, cause: null })),
						}),
						Effect.result,
					);
				const left = yield* bounded(
					(agent === "claude" ? claude : codex).signOut.pipe(Effect.provideService(LoginProfile, profile)),
					"The sign-out timed out.",
				);
				// Read again whatever the agent said, since a failed sign-out may still have removed the login.
				const status = yield* bounded(
					adapters[agent].checkAuth({ mode: "subscription", ...(profile ? { profileDir: profile.dir } : {}) }),
					"Account verification timed out.",
				);
				const now = Result.isSuccess(status) ? status.success.status : "unknown";
				forgetModels(agent);
				if (now === "loggedOut" || (Result.isSuccess(left) && now !== "loggedIn")) {
					yield* registry.rotate(agent, "subscription", instance);
				}
				if (Result.isFailure(left)) return yield* Effect.fail(left.failure);
				if (now === "loggedIn") {
					return yield* new AgentProcessError({ message: "The account is still signed in.", cause: null });
				}
				if (now === "unknown") {
					return yield* new AgentProcessError({
						message: "Could not check that the account is signed out.",
						cause: null,
					});
				}
			}).pipe(
				Effect.onExit((exit) =>
					PubSub.publish(agentLogins, { agent, action: "signOut", success: Exit.isSuccess(exit) }),
				),
				Effect.ensuring(Effect.sync(() => signingOut.delete(instance))),
			);
		});
		// How work on a sign-in is billed. Without an instance it is the agent's own sign-in.
		const billingOf = Effect.fn("SessionService.billingOf")(function* (agent: AgentKind, instance?: string) {
			const { timeout } = yield* AgentProbeSettings;
			const status = yield* Effect.gen(function* () {
				const profile = instance && named(instance) ? { profileDir: yield* privateHome(instance) } : {};
				return yield* adapters[agent].checkAuth({ mode: "subscription", ...profile });
			}).pipe(
				Effect.timeout(timeout),
				Effect.catch((cause) =>
					Effect.logWarning("Could not check how an account is billed", cause).pipe(Effect.as(null)),
				),
			);
			if (status?.status === "loggedIn") return status.payPerUse ? ("payPerUse" as const) : ("plan" as const);
			return status?.status === "loggedOut" ? ("loggedOut" as const) : ("unknown" as const);
		});

		// A client that disconnects must not leave an account signed out with its chats still bound to it.
		const signOut = (agent: AgentKind, id?: string, stopRunning?: boolean) =>
			signOutOnce(agent, id, stopRunning).pipe(
				loginLocks[agent].withPermit,
				Effect.forkIn(serviceScope),
				Effect.flatMap(Fiber.join),
			);

		// Codex's sign-in returns to its own callback server, so only Claude ever waits for a pasted code.
		const submitLoginCode = Effect.fn("SessionService.submitLoginCode")(function* (
			agent: AgentKind,
			code: string,
			id?: string,
		) {
			if (agent === "codex") {
				return yield* new LoginNotPendingError({ agent });
			}
			yield* claude
				.submitLoginCode(code)
				.pipe(Effect.provideService(LoginProfile, id && named(id) ? { id, dir: directory(id) } : undefined));
		});

		const deniedKeys = new Set<AgentKind>();
		const deniedMessage = "Keychain access failed. Unlock it and restart Octopus, or save a replacement key.";
		const rememberKey = Effect.fnUntraced(function* (agent: AgentKind, present: boolean) {
			deniedKeys.delete(agent);
			forgetModels(agent);
			yield* saveSetting(keySetting(agent), present ? "yes" : "no");
		});

		const authFor = Effect.fnUntraced(function* ({ agent, authMode, providerInstanceId }: SessionRow) {
			if (authMode === "subscription") {
				if (providerInstanceId && named(providerInstanceId)) {
					const profileDir = yield* privateHome(providerInstanceId).pipe(
						Effect.mapError(
							() =>
								new AgentUnavailableError({
									agent,
									availability: { status: "unknown", message: "Private provider directory unavailable." },
								}),
						),
					);
					return { mode: "subscription" as const, profileDir };
				}
				return { mode: "subscription" } satisfies StartSessionInput["auth"];
			}
			const presence = yield* readSetting(keySetting(agent));
			if (presence === "no")
				return yield* new AgentUnavailableError({ agent, availability: { status: "needsApiKey" } });
			const slot = credentialSlot(agent, instanceOf({ agent, authMode, providerInstanceId }));
			if (!slot)
				return yield* new AgentUnavailableError({
					agent,
					availability: { status: "unknown", message: "Invalid provider instance." },
				});
			const apiKey = yield* credentials.get(slot).pipe(
				Effect.tapError((cause) => Effect.logWarning("Could not read the provider credential", cause)),
				Effect.catchTag("CredentialStoreError", () => {
					deniedKeys.add(agent);
					return Effect.fail(
						new AgentUnavailableError({ agent, availability: { status: "unknown", message: deniedMessage } }),
					);
				}),
			);
			if (presence === undefined || Option.isNone(apiKey)) yield* rememberKey(agent, Option.isSome(apiKey));
			if (Option.isNone(apiKey)) {
				return yield* new AgentUnavailableError({ agent, availability: { status: "needsApiKey" } });
			}
			return { mode: "apiKey", apiKey: apiKey.value } satisfies StartSessionInput["auth"];
		});

		// A workspace's code is trusted when its project is, unless it is a fork's pull request.
		const workspaceTrust = Effect.fnUntraced(function* (workspaceId: string) {
			const [target] = yield* database.query((db) =>
				db
					.select({
						path: workspace.path,
						status: workspace.status,
						projectTrusted: project.trusted,
						projectKind: project.kind,
						fromFork: workspace.fromFork,
					})
					.from(workspace)
					.innerJoin(project, eq(workspace.projectId, project.id))
					.where(eq(workspace.id, workspaceId)),
			);
			// The foreign key keeps the workspace while a session in it exists.
			if (target === undefined) return yield* Effect.die("The session's workspace is missing");
			// Checked again now: the folder may have switched to a fork's branch since, as with `gh pr checkout`.
			const fromFork = target.status === "active" ? yield* holdsForkCode(target, target.projectKind) : target.fromFork;
			return { ...target, fromFork, trusted: target.projectTrusted && !fromFork };
		});

		const taskTools = yield* Effect.serviceOption(TaskTools);
		const taskBinding = (id: string) =>
			database
				.query((db) =>
					db
						.select({
							conversation: sql<number>`coalesce(json_extract(${task.state}, '$.conversation'),0)`,
							billing: sql<string | null>`json_extract(${task.state}, '$.billing')`,
							sharedRead: sql<number>`coalesce(json_extract(${task.state}, '$.sharedRead'),0)`,
							status: task.status,
						})
						.from(taskRun)
						.innerJoin(task, eq(task.id, taskRun.taskId))
						.where(eq(taskRun.sessionId, id))
						.limit(1),
				)
				.pipe(Effect.map((rows) => rows[0]));
		// Forks and provider changes start without a native conversation, so the agent gets the recent messages, and the
		// latest commands in the space they leave. Older ones are left out first.
		const priorConversation = Effect.fnUntraced(function* (sessionId: string) {
			const messages = yield* database.query((db) =>
				db
					.select({
						sequence: sessionEvent.sequence,
						type: sessionEvent.type,
						text: sql<string>`substr(json_extract(${sessionEvent.payload}, '$.text'),-8000)`,
					})
					.from(sessionEvent)
					.where(
						and(
							eq(sessionEvent.sessionId, sessionId),
							inArray(sessionEvent.type, ["user.message", "message.completed"]),
						),
					)
					.orderBy(desc(sessionEvent.sequence))
					.limit(40),
			);
			const oldest = messages.at(-1);
			if (oldest === undefined) return "";
			let space = HANDOFF_LENGTH;
			const lines: Array<{ readonly sequence: number; readonly line: string }> = [];
			const keep = (sequence: number, entry: object) => {
				const line = JSON.stringify(entry);
				space -= line.length + 1;
				if (space >= 0) lines.push({ sequence, line });
				return space >= 0;
			};
			const fits = messages.every(({ sequence, type, text }) =>
				keep(sequence, { role: type === "user.message" ? "user" : "assistant", text }),
			);
			if (fits) {
				const output = sql`json_extract(${sessionEvent.payload}, '$.output')`;
				const commands = yield* database.query((db) =>
					db
						.select({
							sequence: sessionEvent.sequence,
							command: sql<string>`substr(json_extract(${sessionEvent.payload}, '$.tool.command'),1,1000)`,
							status: sql<string>`json_extract(${sessionEvent.payload}, '$.status')`,
							// The end says how a command went.
							output: sql<
								string | null
							>`case when length(${output})>${HANDOFF_OUTPUT_LENGTH} then '[truncated]'||char(10)||substr(${output},${-HANDOFF_OUTPUT_LENGTH}) else ${output} end`,
						})
						.from(sessionEvent)
						.where(
							and(
								eq(sessionEvent.sessionId, sessionId),
								gt(sessionEvent.sequence, oldest.sequence),
								eq(sessionEvent.type, "tool.completed"),
								sql`json_extract(${sessionEvent.payload}, '$.tool.kind')='command'`,
							),
						)
						.orderBy(desc(sessionEvent.sequence))
						.limit(20),
				);
				commands.every(({ sequence, ...command }) => keep(sequence, { role: "assistant", ...command }));
			}
			return lines
				.sort((a, b) => a.sequence - b.sequence)
				.map(({ line }) => line)
				.join("\n");
		});
		const checkProfile = Effect.fnUntraced(function* (
			workspaceId: string,
			agent: AgentKind,
			billing: AgentAuthMode,
			requested?: string,
		) {
			const unavailable = new AgentUnavailableError({
				agent,
				availability: { status: "unknown", message: "Provider instance unavailable or disabled for this project." },
			});
			const [root] = yield* database.query((db) =>
				db.select({ projectId: workspace.projectId }).from(workspace).where(eq(workspace.id, workspaceId)),
			);
			if (!root) return yield* unavailable;
			const profiles = yield* registry
				.list({ version: 2, projectId: root.projectId })
				.pipe(Effect.mapError(() => unavailable));
			const profile = profiles.instances.find(
				(p) => p.id === (requested ?? profileId(agent, billing)) && p.agent === agent && p.billing === billing,
			);
			if (
				!profile?.enabled ||
				(requested !== undefined && requested !== profile.id) ||
				!adapters[agent].authModes.includes(billing)
			)
				return yield* unavailable;
			return profile;
		});
		const verifyBinding = Effect.fnUntraced(function* (row: SessionRow) {
			const profile = yield* checkProfile(
				row.workspaceId,
				row.agent,
				row.authMode,
				row.providerInstanceId ?? undefined,
			);
			if (signingOut.has(profile.id))
				return yield* new AgentUnavailableError({
					agent: row.agent,
					availability: { status: "unknown", message: "This account is signing out." },
				});
			if (row.providerAuthEpoch !== null && profile.authEpoch !== row.providerAuthEpoch)
				return yield* new AgentUnavailableError({
					agent: row.agent,
					availability: {
						status: "unknown",
						message: "Provider credentials changed. Start a new conversation to use the current sign-in.",
					},
				});
			return profile;
		});
		// A new sign-in or key takes over the account's chats: the next message moves its chat to it. The CLI keeps a
		// conversation in the account's folder, so the agent goes on where it was. Callers hold the chat's process lock.
		// Only what the user does may move it onto any account. A message from a helper or a lead never moves it onto one
		// that pays per use, and a paused chat that continues by itself never moves.
		const moveToCurrentSignIn = Effect.fnUntraced(function* (row: SessionRow, sender: MessageSender) {
			const { authEpoch } = yield* checkProfile(
				row.workspaceId,
				row.agent,
				row.authMode,
				row.providerInstanceId ?? undefined,
			);
			if (row.providerAuthEpoch === null || row.providerAuthEpoch === authEpoch) return row;
			if (
				sender === "timer" ||
				(sender === "agent" &&
					row.authMode === "subscription" &&
					(yield* billingOf(row.agent, instanceOf(row))) !== "plan")
			)
				return yield* signInChanged(row.agent);
			const runtime = runtimes.get(row.id);
			if (runtime !== undefined) {
				if (isBusy(runtime.status) || runtime.outstanding > 0)
					return yield* new AgentUnavailableError({
						agent: row.agent,
						availability: {
							status: "unknown",
							message: "The sign-in changed while this chat works. Wait for it to finish or stop it, then send again.",
						},
					});
				// It still runs on the old sign-in.
				yield* stopRuntime(runtime);
			}
			yield* updateSession(row.id, { providerAuthEpoch: authEpoch });
			// Agreed to for the sign-in before.
			if (row.limitPause !== null) yield* changePause(row.id, setContinues(false));
			yield* Effect.logInfo("Moved a chat to the account's current sign-in").pipe(
				Effect.annotateLogs({ sessionId: row.id, agent: row.agent }),
			);
			return yield* getRow(row.id);
		});
		const validateSelection = Effect.fnUntraced(function* (
			row: Pick<SessionRow, "agent" | "model" | "effort" | "providerInstanceId" | "authMode">,
			runtimeAuth?: AgentAuth,
		) {
			// Listing an API key's models needs the key itself. Starting the agent reads it and checks the selection then.
			if (row.authMode === "apiKey" && !runtimeAuth) return;
			const id = instanceOf(row);
			const auth: AgentAuth = {
				mode: "subscription",
				...(named(id)
					? {
							profileDir: yield* privateHome(id).pipe(
								Effect.mapError(
									() =>
										new AgentUnavailableError({
											agent: row.agent,
											availability: { status: "unknown", message: "Private profile unavailable." },
										}),
								),
							),
						}
					: {}),
			};
			const { models } = yield* modelsOf(row.agent, runtimeAuth ?? auth, id).pipe(
				Effect.catch(unavailableAfterFailure(row.agent)),
			);
			const selected = models.find((m) => m.id === row.model);
			if (!selected || (row.effort !== null && !selected.efforts.includes(row.effort)))
				return yield* new AgentUnavailableError({
					agent: row.agent,
					availability: {
						status: "unknown",
						message: selected ? "Unsupported reasoning effort for this model." : "Model unavailable on this account.",
					},
				});
		});

		const startRuntime = Effect.fnUntraced(function* (found: SessionRow, sender: MessageSender) {
			let row = found;
			const target = yield* workspaceTrust(row.workspaceId);
			// An archived worktree folder is gone, and an archived in-place workspace should stay quiet.
			if (target.status === "archived") {
				return yield* new WorkspaceArchivedError({ workspaceId: row.workspaceId });
			}
			const binding = yield* verifyBinding(row);
			let auth: AgentAuth = yield* authFor(row);
			if (auth.mode === "subscription") {
				const { timeout } = yield* AgentProbeSettings;
				const signedIn = Effect.gen(function* () {
					const status = yield* adapters[found.agent].checkAuth(auth).pipe(
						Effect.timeoutOrElse({
							duration: timeout,
							orElse: () =>
								Effect.fail(new AgentProcessError({ message: "Account verification timed out.", cause: null })),
						}),
						Effect.catch(unavailableAfterFailure(found.agent)),
					);
					if (status.status !== "loggedIn")
						return yield* new AgentUnavailableError({ agent: found.agent, availability: fromAuthStatus(status) });
					return status;
				});
				let status = yield* signedIn;
				const identity = identityOf(status);
				if (
					identity &&
					!(yield* registry.observe(binding.id, binding.authEpoch, identity).pipe(
						Effect.tapError((cause) => Effect.logWarning("Could not verify the provider identity", cause)),
						Effect.mapError(
							() =>
								new AgentUnavailableError({
									agent: row.agent,
									availability: {
										status: "unknown",
										message: "Could not check which account is signed in. Try again.",
									},
								}),
						),
					))
				) {
					// Someone signed in to another account, here or outside Octopus.
					forgetModels(row.agent);
					row = yield* moveToCurrentSignIn(row, sender);
					// It can also have been a sign-out in Octopus.
					status = yield* signedIn;
					// Or changed once more since the move allowed it.
					if (sender === "agent" && status.payPerUse) return yield* signInChanged(row.agent);
				}
				if (status.payPerUse) auth = { ...auth, payPerUse: true };
			}
			yield* validateSelection(row, auth);
			yield* verifyBinding(row);
			let mode = row.mode ?? defaultMode(row.agent);
			// The project may have lost its trust since full access was chosen.
			if (mode === "fullAccess" && !target.trusted) {
				mode = defaultMode(row.agent);
				yield* Effect.logWarning("Starting a full access session in its default mode, its code is not trusted").pipe(
					Effect.annotateLogs({ sessionId: row.id }),
				);
			}
			const scope = yield* Scope.make();
			// Nothing else owns the process until the runtime is registered, so a failure before that stops it.
			const runtime = yield* Effect.gen(function* () {
				const bound = yield* taskBinding(row.id);
				if (bound?.billing && bound.billing !== auth.mode)
					return yield* new AgentProcessError({
						message: "The delegated billing mode changed. Check the original account before retrying.",
						cause: null,
					});
				const taskInvoke = Option.isSome(taskTools)
					? ((yield* taskTools.value.lookup(row.id)) ??
						(target.trusted && (!bound || bound.conversation) ? taskTools.value.chat(toSession(row)) : undefined))
					: undefined;
				if (bound?.sharedRead && mode !== "readOnly")
					return yield* new AgentProcessError({ message: "Shared readers require read-only access.", cause: null });
				const handle = yield* adapters[row.agent]
					.startSession({
						cwd: target.path,
						...(taskInvoke ? { taskInvoke } : {}),
						model: row.model,
						effort: row.effort,
						mode,
						trustProjectSettings: target.trusted,
						auth,
						...(row.nativeSessionId === null ? {} : { resumeId: row.nativeSessionId }),
					})
					.pipe(Scope.provide(scope), Effect.catch(unavailableAfterFailure(row.agent)));
				const nextSequence = yield* nextSequenceOf(row.id);
				const history = nextSequence && row.nativeSessionId === null ? yield* priorConversation(row.id) : "";

				const created: Runtime = {
					instanceKey: accountOf(row),
					priorConversation: history,
					pendingResume: history ? { nativeSessionId: null } : undefined,
					sessionId: row.id,
					workspaceId: row.workspaceId,
					agent: row.agent,
					handle,
					scope,
					done: yield* Deferred.make<void>(),
					ending: false,
					idleSince: clock.currentTimeNanosUnsafe(),
					nextSequence,
					outstanding: 0,
					unsent: [],
					approvals: new Map(),
					streamed: new Map(),
					commands: new Set(),
					quiet: undefined,
					resting: isBusy(row.status) ? "idle" : row.status,
					status: row.status,
					turn: undefined,
				};
				// Last before it is registered: a sign-out that began meanwhile could not see this process to close it.
				yield* verifyBinding(row);
				return created;
			}).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
			runtimes.set(row.id, runtime);
			yield* consume(runtime).pipe(Effect.forkIn(consumers));
			yield* Effect.logInfo("Started agent process").pipe(
				Effect.annotateLogs({ sessionId: row.id, agent: row.agent, resumed: row.nativeSessionId !== null }),
			);
			return runtime;
		});

		const ensureRuntime = Effect.fnUntraced(function* (sessionId: string, sender: MessageSender = "user") {
			const existing = runtimes.get(sessionId);
			if (existing !== undefined) {
				if (!existing.ending) return existing;
				// Its last events and status must be saved before the replacement reads them.
				yield* Deferred.await(existing.done);
			}
			const row = yield* moveToCurrentSignIn(yield* getRow(sessionId), sender);
			if (maintenance.updating.has(row.agent))
				return yield* new AgentUnavailableError({
					agent: row.agent,
					availability: { status: "unknown", message: "CLI update in progress. Try again when it finishes." },
				});
			const key = row.agent + ":" + row.id;
			maintenance.starting.add(key);
			return yield* startRuntime(row, sender).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						maintenance.starting.delete(key);
					}),
				),
			);
		});

		const checkImagesSupported = Effect.fnUntraced(function* (sessionId: string) {
			const row = yield* getRow(sessionId);
			yield* verifyBinding(row);
			const auth = yield* authFor(row);
			const { models } = yield* modelsOf(row.agent, auth, row.providerInstanceId ?? undefined).pipe(
				Effect.catch(unavailableAfterFailure(row.agent)),
			);
			const model = models.find((candidate) => candidate.id === row.model);
			// An unlisted model is left to the agent, which knows its own models best.
			if (model?.supportsImages === false) {
				return yield* new ImagesNotSupportedError({ model: model.label });
			}
		});

		// A file left behind only costs disk space, so the caller goes on, but the failure is logged.
		const removeImage = (path: string) =>
			fs
				.remove(path)
				.pipe(Effect.catchTag("PlatformError", (cause) => Effect.logWarning("Could not remove a stored image", cause)));

		// Written to disk before the agent sees them: Codex reads them from there, and history shows them later.
		const storeImages = Effect.fnUntraced(function* (sessionId: string, images: ReadonlyArray<ImageData>) {
			if (images.length === 0) return [];
			const directory = attachmentsDir(sessionId);
			yield* fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
			const written: Array<string> = [];
			return yield* Effect.forEach(images, ({ mediaType, base64 }) =>
				Effect.gen(function* () {
					const id = yield* newId;
					const path = join(directory, id);
					const bytes = yield* Effect.fromResult(Base64.decode(base64));
					yield* fs.writeFile(path, bytes, { mode: PRIVATE_FILE_MODE });
					written.push(path);
					return { id, mediaType, base64, path } satisfies UserImage;
				}),
			).pipe(
				// The message is never sent then, so nothing will ask for the images already written.
				Effect.onError(() => Effect.forEach(written, removeImage, { discard: true })),
			);
		}, Effect.provide(services));

		// Saved just before the agent sees the message, so "Revert to here" can undo everything from it on.
		// A failure only costs that checkpoint, so the message still goes.
		const saveTurnCheckpoint = Effect.fnUntraced(
			function* (sessionId: string, messageId: string) {
				const row = yield* getRow(sessionId);
				const { path, projectKind } = yield* workspaceTrust(row.workspaceId);
				if (projectKind === "folder") return;
				yield* saveCheckpoint(path, checkpointRef(row.workspaceId, sessionId, messageId));
			},
			Effect.provide(services),
			Effect.catch((cause) => Effect.logWarning("Could not save a checkpoint before the message", cause)),
		);

		// Callers hold this session's process lock.
		const deliver = Effect.fnUntraced(function* (
			sessionId: string,
			text: string,
			images: ReadonlyArray<ImageData>,
			steer: boolean,
			sender: MessageSender = "user",
		) {
			yield* verifyBinding(yield* moveToCurrentSignIn(yield* getRow(sessionId), sender));
			if (images.length > 0) yield* checkImagesSupported(sessionId);
			const current = yield* ensureRuntime(sessionId, sender);
			const message = {
				id: yield* newId.pipe(Effect.provide(services)),
				text,
				images: yield* storeImages(sessionId, images),
			};
			// The process may have ended while the message was prepared. Its runtime is gone then, and the
			// message goes to a new one.
			const runtime = current.ending ? yield* ensureRuntime(sessionId, sender) : current;
			// Starting the agent can have moved the chat to another sign-in.
			const boundRow = yield* getRow(sessionId);
			// Taken when the message's turn starts, so a queued message's checkpoint holds the turns before it.
			const beforeTurn = saveTurnCheckpoint(sessionId, message.id);
			// A queued message dropped before its turn is never stored, so nothing will ask for its images.
			const discard = Effect.forEach(message.images, ({ path }) => removeImage(path), { discard: true });
			const authorize = verifyBinding(boundRow).pipe(
				Effect.asVoid,
				Effect.mapError(
					(cause) => new AgentProcessError({ message: "Provider unavailable or disabled before dispatch.", cause }),
				),
			);
			const queue = { beforeTurn, discard, authorize };
			const outgoing = runtime.priorConversation
				? { ...message, priorConversation: runtime.priorConversation }
				: message;
			// Counted before sending, so the turn's own completion can never arrive first.
			const count = Effect.suspend(() => {
				runtime.outstanding++;
				return refreshStatus(runtime);
			});
			const send = runtime.handle.sendMessage(outgoing, { ...queue, steer }).pipe(
				// The turn can end between the agent saying it runs and the steer reaching it, and Codex then
				// refuses the steer. The message waits for its own turn instead of failing.
				Effect.catchTag("AgentProtocolError", (error) =>
					steer
						? Effect.logWarning("The agent refused a steer, so the message waits for its own turn", error).pipe(
								Effect.andThen(runtime.handle.sendMessage(outgoing, queue)),
							)
						: Effect.fail(error),
				),
				Effect.tapError((error) =>
					error._tag === "SessionBusyError"
						? Effect.void
						: Effect.logWarning("Could not send the agent message", error),
				),
				Effect.mapError((error) => (error._tag === "SessionBusyError" ? error : toUnavailable(runtime.agent)(error))),
			);
			// Also uncounted on interruption, for example when the client disconnects mid-send.
			const sent = yield* Effect.uninterruptibleMask((restore) =>
				Effect.andThen(count, restore(send)).pipe(
					Effect.onExit((exit) =>
						Exit.isSuccess(exit)
							? Effect.void
							: Effect.gen(function* () {
									// The process may have ended meanwhile, which already cleared the count.
									runtime.outstanding = Math.max(0, runtime.outstanding - 1);
									yield* refreshStatus(runtime);
									// The message was not stored, so nothing will ever ask for its images.
									yield* Effect.forEach(message.images, ({ path }) => removeImage(path));
								}),
					),
				),
			);
			if (sent === "steered") {
				runtime.outstanding--;
				yield* refreshStatus(runtime);
			}
			return message.id;
		});

		const sendMessage = Effect.fn("SessionService.sendMessage")((...args: Parameters<typeof deliver>) =>
			Effect.annotateCurrentSpan({ sessionId: args[0] }).pipe(
				Effect.andThen(withProcessLock(args[0], deliver(...args))),
			),
		);

		// Claims the pause before it sends, so Continue now and the timer cannot both send. A crash in between leaves
		// it "continuing", which the next start turns into "uncertain".
		const continuePaused = Effect.fn("SessionService.continuePaused")(
			// The timer names the reset it waited for, so it cannot continue a newer pause by mistake.
			function* (sessionId: string, dueReset: string | undefined) {
				const row = yield* getRow(sessionId);
				const pause = row.limitPause;
				if (pause === null) return yield* new SessionNotPausedError({ sessionId, reason: "notPaused" });
				const claim =
					dueReset !== undefined
						? changePause(
								sessionId,
								sql`json_set(${setPauseState("continuing")}, '$.continued', ${pause.continued + 1})`,
								and(continuesByItself, sql`${pauseField("resetsAt")} = ${dueReset}`),
							)
						: changePause(
								sessionId,
								setPauseState("continuing"),
								and(inArray(pauseField("state"), ["waiting", "uncertain"]), notBusy),
							);
				// A failed delivery never reached the agent, so the chat is paused as before.
				const spent = dueReset !== undefined && pause.continued + 1 >= MAX_AUTOMATIC_CONTINUES;
				const release = changePause(
					sessionId,
					spent
						? sql`json_set(${setPauseState(pause.state)}, '$.continueAtReset', json('false'))`
						: setPauseState(pause.state),
					sql`${pauseField("state")} = 'continuing'`,
				).pipe(
					Effect.catchTag("LocalDatabaseError", (cause) =>
						Effect.logError("Could not pause a chat again after its message was not sent", cause).pipe(
							Effect.annotateLogs({ sessionId }),
						),
					),
				);
				// A caller that goes away right after the claim must still release it.
				yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						if ((yield* claim) === undefined) {
							return yield* new SessionNotPausedError({ sessionId, reason: "running" });
						}
						yield* restore(
							deliver(sessionId, CONTINUE_MESSAGE, [], false, dueReset === undefined ? "user" : "timer"),
						).pipe(Effect.onError(() => release));
					}),
				);
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		const setContinueAtReset = Effect.fn("SessionService.setContinueAtReset")(function* (
			sessionId: string,
			enabled: boolean,
		) {
			const session = yield* changePause(sessionId, setContinues(enabled));
			if (session !== undefined) return session;
			yield* getRow(sessionId);
			return yield* new SessionNotPausedError({ sessionId, reason: "notPaused" });
		});

		// Waits for a message that is just going out, so a caller that stops the chat next also stops that turn.
		const clearLimitPause = Effect.fn("SessionService.clearLimitPause")(
			function* (sessionId: string) {
				yield* changePause(sessionId, null);
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		// Unlike sendMessage with steer, a message the turn cannot take is not queued here, so its caller can keep it
		// safely across a restart. An agent that is not running is never started for it.
		const steerMessage = Effect.fn("SessionService.steerMessage")(
			function* (sessionId: string, id: string, text: string) {
				const row = yield* getRow(sessionId);
				const runtime = runtimes.get(sessionId);
				if (runtime === undefined || runtime.ending) return "unavailable" as const;
				const prepare = saveTurnCheckpoint(sessionId, id).pipe(
					Effect.andThen(verifyBinding(row)),
					Effect.mapError(
						(cause) => new AgentProcessError({ message: "Provider unavailable or disabled before dispatch.", cause }),
					),
					Effect.asVoid,
				);
				return yield* runtime.handle
					.steerMessage({ id, text, images: [] }, prepare)
					.pipe(Effect.catch(unavailableAfterFailure(runtime.agent)));
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		const listCommands = Effect.fn("SessionService.listCommands")(
			function* (sessionId: string) {
				const runtime = yield* ensureRuntime(sessionId);
				return yield* runtime.handle.listCommands.pipe(Effect.catch(unavailableAfterFailure(runtime.agent)));
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		const findMessageCheckpoint = Effect.fnUntraced(function* (sessionId: string, messageId: string) {
			const row = yield* getRow(sessionId);
			const target = yield* workspaceTrust(row.workspaceId);
			if (target.status === "archived") {
				return yield* new WorkspaceArchivedError({ workspaceId: row.workspaceId });
			}
			if (target.projectKind === "folder") return yield* new RequiresGitError({});
			const checkpoint = yield* findCheckpoint(target.path, checkpointRef(row.workspaceId, sessionId, messageId));
			if (checkpoint === null) return yield* new CheckpointNotFoundError({ sessionId, messageId });
			return { row, path: target.path, checkpoint };
		});

		const previewRevert = Effect.fn("SessionService.previewRevert")(function* (sessionId: string, messageId: string) {
			const { path, checkpoint } = yield* findMessageCheckpoint(sessionId, messageId);
			return (yield* changesSince(path, checkpoint)).files;
		}, Effect.provide(services));

		// Every chat in the workspace shares its folder, so none may be writing files while they change.
		const revertToMessage = Effect.fn("SessionService.revertToMessage")(function* (
			sessionId: string,
			messageId: string,
		) {
			yield* Effect.annotateCurrentSpan({ sessionId, messageId });
			const { row, path, checkpoint } = yield* findMessageCheckpoint(sessionId, messageId);
			const working = yield* database.query((db) =>
				db
					.select({ id: agentSession.id })
					.from(agentSession)
					.where(
						and(
							eq(agentSession.workspaceId, row.workspaceId),
							inArray(agentSession.status, ["running", "awaitingApproval"]),
						),
					)
					.limit(1),
			);
			if (working.length > 0) return yield* new WorkspaceAgentsBusyError({ workspaceId: row.workspaceId });
			const { now, files } = yield* changesSince(path, checkpoint);
			// Kept so the revert itself can be undone with git.
			yield* runGit(path, ["update-ref", beforeRevertRef(row.workspaceId, sessionId), now]);
			yield* restoreCheckpoint(path, checkpoint, now);
			yield* Effect.logInfo("Reverted a workspace to a checkpoint").pipe(
				Effect.annotateLogs({ sessionId, messageId, files: files.length }),
			);
			return files;
		}, Effect.provide(services));

		const respondToApproval = Effect.fn("SessionService.respondToApproval")(function* (
			sessionId: string,
			requestId: string,
			decision: ApprovalDecision,
		) {
			const runtime = runtimes.get(sessionId);
			if (runtime === undefined) {
				yield* getRow(sessionId);
				return yield* new ApprovalNotFoundError({ requestId });
			}
			yield* runtime.handle.respondToApproval(requestId, decision);
		});

		// Approving switches the chat to the chosen mode. An agent that waits for a message after its plan, as
		// Codex does, then gets the one its own CLI sends.
		const respondToPlan = Effect.fn("SessionService.respondToPlan")(function* (
			sessionId: string,
			requestId: string,
			answer: PlanAnswer,
		) {
			const row = yield* getRow(sessionId);
			const runtime = runtimes.get(sessionId);
			if (runtime === undefined) return yield* new PlanNotFoundError({ requestId });
			// Checked first, so a refused mode leaves the plan waiting for another answer.
			if (answer.type === "approve") yield* checkModeAllowed(row, answer.mode);
			const next = yield* runtime.handle.respondToPlan(requestId, answer);
			if (answer.type === "approve") {
				yield* updateSettings(
					sessionId,
					{ model: row.model, effort: row.effort, mode: answer.mode },
					undefined,
					row.agent,
				);
			}
			if (Option.isSome(next)) yield* sendMessage(sessionId, next.value, [], false);
		});

		const answerQuestion = Effect.fn("SessionService.answerQuestion")(function* (
			sessionId: string,
			requestId: string,
			answers: QuestionAnswers,
		) {
			const runtime = runtimes.get(sessionId);
			if (runtime === undefined) {
				yield* getRow(sessionId);
				return yield* new QuestionNotFoundError({ requestId });
			}
			yield* runtime.handle.answerQuestion(requestId, answers);
		});

		// The message that continues a chat left the queue before the agent got it. The chat stays paused until the
		// user says so.
		const pauseIfUnsent = Effect.fnUntraced(function* (sessionId: string) {
			if (yield* messageArrived(sessionId)) return;
			yield* changePause(
				sessionId,
				sql`json_set(${setPauseState("waiting")}, '$.continueAtReset', json('false'))`,
				sql`${pauseField("state")} = 'continuing'`,
			);
		});

		// Returns the queued messages it dropped, with their images, so the user can send them again.
		const interrupt = Effect.fn("SessionService.interrupt")(function* (sessionId: string) {
			const runtime = runtimes.get(sessionId);
			if (runtime === undefined) {
				yield* getRow(sessionId);
				return [];
			}
			const dropped = yield* runtime.handle.dropQueued;
			runtime.outstanding = Math.max(0, runtime.outstanding - dropped.length);
			if (dropped.length > 0) yield* pauseIfUnsent(sessionId);
			yield* refreshStatus(runtime);
			// The messages are out of the queue already, so they go back to the user even when the agent fails to
			// stop. The turn then keeps running, and the user can stop it again.
			yield* runtime.handle.interrupt.pipe(
				Effect.catch((error) => Effect.logWarning("Could not interrupt the agent", error)),
			);
			return dropped.map(({ text, images }) => ({
				text,
				images: images.map(({ mediaType, base64 }) => ({ mediaType, base64 })),
			}));
		});

		const stop = Effect.fn("SessionService.stop")(
			function* (sessionId: string) {
				const runtime = runtimes.get(sessionId);
				if (runtime === undefined) yield* getRow(sessionId);
				else yield* stopRuntime(runtime);
				// A chat someone stopped must not start again by itself. Shutdown and the idle sweep do not come here.
				yield* changePause(sessionId, setContinues(false));
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		// Archiving a workspace releases every agent process in it.
		const stopWorkspace = Effect.fn("SessionService.stopWorkspace")((workspaceId: string) =>
			stopRuntimes((runtime) => runtime.workspaceId === workspaceId),
		);

		// Only once the workspace is archived: an archive that fails leaves its chats usable.
		const deleteWorkspaceAttachments = Effect.fn("SessionService.deleteWorkspaceAttachments")(function* (
			workspaceId: string,
		) {
			const sessions = yield* database.query((db) =>
				db.select({ id: agentSession.id }).from(agentSession).where(eq(agentSession.workspaceId, workspaceId)),
			);
			for (const { id } of sessions) {
				yield* fs.remove(attachmentsDir(id), { recursive: true, force: true });
			}
		});

		const getAttachment = Effect.fn("SessionService.getAttachment")(function* (
			sessionId: string,
			attachmentId: string,
		) {
			yield* getRow(sessionId);
			// Looking the id up in the session's stored images also keeps it from naming any other file.
			const [attachment] = yield* database.query((db) =>
				db
					.select()
					.from(sessionAttachment)
					.where(and(eq(sessionAttachment.id, attachmentId), eq(sessionAttachment.sessionId, sessionId))),
			);
			const mediaType = decodeMediaType(attachment?.mediaType);
			if (attachment === undefined || Option.isNone(mediaType)) {
				return yield* new AttachmentNotFoundError({ attachmentId });
			}
			const bytes = yield* fs.readFile(join(attachmentsDir(sessionId), attachment.id)).pipe(
				Effect.catchIf(
					(error) => error.reason._tag === "NotFound",
					() => Effect.fail(new AttachmentNotFoundError({ attachmentId })),
				),
			);
			return { mediaType: mediaType.value, base64: Base64.encode(bytes) } satisfies ImageData;
		});

		const create = Effect.fn("SessionService.create")(function* (
			input: {
				readonly workspaceId: string;
				readonly providerInstanceId?: string;
				readonly agent: AgentKind;
				readonly model: string;
				readonly effort: string | null;
			},
			beforePublish?: (id: string) => Effect.Effect<void>,
			pinnedAuth?: AgentAuthMode,
			initialMode?: AgentMode,
			expectedAuthEpoch?: number,
		) {
			const found = yield* database.query((db) =>
				db.$count(workspace, and(eq(workspace.id, input.workspaceId), eq(workspace.status, "active"))),
			);
			if (found === 0) {
				return yield* new WorkspaceNotFoundError({ workspaceId: input.workspaceId });
			}
			const { providerInstanceId, ...fields } = input;
			const authMode =
				pinnedAuth ??
				(providerInstanceId && named(providerInstanceId) ? "subscription" : yield* authModeOf(input.agent));
			const profile = yield* checkProfile(input.workspaceId, input.agent, authMode, providerInstanceId);
			if (expectedAuthEpoch !== undefined && expectedAuthEpoch !== profile.authEpoch)
				return yield* new AgentUnavailableError({
					agent: input.agent,
					availability: {
						status: "unknown",
						message: "Provider credentials changed while the task was queued. Select the account again.",
					},
				});
			const now = yield* nowIso;
			const row: SessionRow = {
				id: yield* newId,
				...fields,
				providerInstanceId: profile.id,
				providerAuthEpoch: profile.authEpoch,
				nativeSessionId: null,
				limitPause: null,
				workedBy: null,
				authMode,
				mode: initialMode ?? defaultMode(input.agent),
				status: "idle",
				title: null,
				createdAt: now,
				updatedAt: now,
			};
			if (providerInstanceId && !pinnedAuth) yield* validateSelection(row);
			if (beforePublish) yield* beforePublish(row.id);
			yield* database
				.query((db) => db.insert(agentSession).values(row))
				.pipe(
					Effect.onError(() =>
						beforePublish && Option.isSome(taskTools) ? taskTools.value.remove(row.id) : Effect.void,
					),
				);
			const session = toSession(row);
			yield* PubSub.publish(sessionChanges, session);
			return session;
		}, Effect.provide(services));

		const fork = Effect.fn("SessionService.fork")(function* (source: SessionRow, beforeMessageId: string | null) {
			const now = yield* nowIso;
			const id = yield* newId;
			const row: SessionRow = {
				...source,
				mode: source.mode === "plan" || source.mode === "readOnly" ? source.mode : "ask",
				id,
				createdAt: now,
				updatedAt: now,
				status: "idle",
				nativeSessionId: null,
				limitPause: null,
				// Who worked last may have done so after the message this copy ends before.
				workedBy: beforeMessageId === null ? source.workedBy : null,
				title: `${beforeMessageId === null ? "Copy" : "Fork"} · ${source.title ?? source.agent}`.slice(0, 120),
			};
			const failure = yield* database.query((db) =>
				db.transaction((tx) =>
					Effect.gen(function* () {
						const active = yield* tx.$count(
							workspace,
							and(eq(workspace.id, row.workspaceId), eq(workspace.status, "active")),
						);
						if (!active) return new WorkspaceNotFoundError({ workspaceId: row.workspaceId });
						let end: number | null = null;
						if (beforeMessageId !== null) {
							const [cut] = yield* tx
								.select({ sequence: sessionEvent.sequence })
								.from(sessionEvent)
								.where(
									and(
										eq(sessionEvent.sessionId, source.id),
										eq(sessionEvent.type, "user.message"),
										sql`json_extract(${sessionEvent.payload},'$.itemId')=${beforeMessageId}`,
									),
								)
								.limit(1);
							if (!cut) return new SessionNotFoundError({ sessionId: source.id });
							end = cut.sequence;
						}
						yield* tx.insert(agentSession).values(row);
						yield* tx.run(sql`insert into sessionEvent (id,sessionId,sequence,type,payload,createdAt)
select 'copy:'||lower(hex(randomblob(16))),${id},row_number() over (order by sequence)-1,type,
case when type='user.message' then json_set(payload,'$.attachments',json('[]'),'$.itemId','copy:'||lower(hex(randomblob(16)))) else payload end,createdAt
from sessionEvent where sessionId=${source.id} and type in ('user.message','message.completed') and (${end} is null or sequence<${end})`);
					}),
				),
			);
			if (failure) return yield* failure;
			const session = toSession(row);
			yield* PubSub.publish(sessionChanges, session);
			return session;
		}, Effect.provide(services));
		const list = (workspaceId: string) =>
			database
				.query((db) =>
					db
						.select()
						.from(agentSession)
						.where(eq(agentSession.workspaceId, workspaceId))
						.orderBy(asc(agentSession.createdAt)),
				)
				.pipe(Effect.map((rows) => rows.map(toSession)));

		const rename = Effect.fn("SessionService.rename")(function* (sessionId: string, title: string) {
			const session = yield* updateSession(sessionId, { title: title.trim() || null });
			if (session === undefined) {
				return yield* new SessionNotFoundError({ sessionId });
			}
			return session;
		});

		const checkModeAllowed = Effect.fnUntraced(function* (
			row: { readonly agent: AgentKind; readonly workspaceId: string },
			mode: AgentMode,
		) {
			if (!adapters[row.agent].capabilities.modes.includes(mode)) {
				return yield* new ModeNotAllowedError({ agent: row.agent, mode, reason: "notOffered" });
			}
			if (mode === "fullAccess") {
				const target = yield* workspaceTrust(row.workspaceId);
				if (!target.trusted) {
					return yield* new ModeNotAllowedError({
						agent: row.agent,
						mode,
						reason: target.fromFork ? "fork" : "untrustedProject",
					});
				}
			}
		});

		// Under the process lock, so a process starting meanwhile cannot miss the change.
		const updateSettings = Effect.fn("SessionService.updateSettings")(
			function* (
				sessionId: string,
				settings: SessionSettings,
				agent?: AgentKind,
				expectedAgent?: AgentKind,
				instance?: string,
			) {
				const row = yield* getRow(sessionId);
				if (expectedAgent !== undefined && row.agent !== expectedAgent) {
					return yield* new ProviderChangeError({
						message: "The provider changed. Reopen the model picker and try again.",
					});
				}
				const binding = yield* taskBinding(sessionId);
				if (binding?.sharedRead && settings.mode !== "readOnly")
					return yield* new ProviderChangeError({ message: "Shared readers require read-only access." });
				if (agent !== undefined && (agent !== row.agent || (instance !== undefined && instance !== instanceOf(row)))) {
					const current = runtimes.get(sessionId);
					if (isBusy(row.status) || (current && (isBusy(current.status) || current.outstanding > 0))) {
						return yield* new ProviderChangeError({
							message: "Finish or stop the current turn before switching providers.",
						});
					}
					if (
						(binding &&
							(!binding.conversation ||
								["running", "starting", "awaitingApproval", "paused"].includes(binding.status))) ||
						(Option.isSome(taskTools) && (yield* taskTools.value.lookup(sessionId)))
					) {
						return yield* new ProviderChangeError({ message: "Task sessions must keep their assigned provider." });
					}
					const mode = row.mode === "plan" || row.mode === "readOnly" ? "plan" : "ask";
					yield* checkModeAllowed({ ...row, agent }, mode);
					const authMode = instance && named(instance) ? "subscription" : yield* authModeOf(agent);
					const profile = yield* checkProfile(row.workspaceId, agent, authMode, instance).pipe(
						Effect.catchTag("AgentUnavailableError", () =>
							Effect.fail(new ProviderChangeError({ message: "Provider disabled or unavailable." })),
						),
					);
					yield* validateSelection({ ...settings, agent, authMode, providerInstanceId: profile.id }).pipe(
						Effect.mapError((e) => new ProviderChangeError({ message: e.message })),
					);
					if (current) yield* stopRuntime(current);
					const changed = yield* updateSession(sessionId, {
						...settings,
						agent,
						mode,
						authMode,
						providerInstanceId: profile.id,
						providerAuthEpoch: profile.authEpoch,
						nativeSessionId: null,
						// The limit was the other account's.
						limitPause: null,
						workedBy: row.workedBy ?? { agent: row.agent, model: row.model },
					});
					if (!changed) return yield* new SessionNotFoundError({ sessionId });
					return changed;
				}
				if (row.model !== settings.model || row.effort !== settings.effort)
					yield* validateSelection({ ...row, ...settings }).pipe(
						Effect.mapError((e) => new ProviderChangeError({ message: e.message })),
					);
				yield* checkModeAllowed(row, settings.mode);
				// Applied before it is stored, so a change the agent refuses never shows as the session's settings.
				const runtime = runtimes.get(sessionId);
				if (runtime !== undefined) {
					yield* runtime.handle.updateSettings(settings);
				}
				const session = yield* updateSession(sessionId, settings);
				if (session === undefined) {
					return yield* new SessionNotFoundError({ sessionId });
				}
				return session;
			},
			(effect, sessionId) => withProcessLock(sessionId, effect),
		);

		// A row that no longer decodes, say after an event's shape changed, is skipped so the rest of the chat
		// still loads.
		const toSessionEvents = (rows: ReadonlyArray<typeof sessionEvent.$inferSelect>) =>
			Effect.gen(function* () {
				const events: Array<SessionEvent> = [];
				for (const row of rows) {
					const event = decodeEventOption(row.payload);
					if (Option.isNone(event)) {
						yield* Effect.logWarning("Skipping a stored event that no longer decodes").pipe(
							Effect.annotateLogs({ sessionId: row.sessionId, sequence: row.sequence }),
						);
						continue;
					}
					events.push(
						new SessionEvent({
							sessionId: row.sessionId,
							sequence: row.sequence,
							event: event.value,
							createdAt: row.createdAt,
						}),
					);
				}
				return events;
			});

		// Up to limit stored events before beforeSequence, oldest first. null reads the latest ones, so a chat
		// opens on its last page and subscribes after it.
		const searchConversations = Effect.fn("SessionService.searchConversations")(function* (query: string) {
			const term = query.trim();
			if (term.length < 2) return [];
			// Match literal text in persisted messages only. Exclude tool payloads, reasoning and attachments.
			const body = sql<string>`json_extract(${sessionEvent.payload}, '$.text')`;
			const position = sql<number>`instr(lower(${body}),lower(${term}))`;
			return yield* database.query((db) =>
				db
					.select({
						sessionId: sessionEvent.sessionId,
						sequence: sessionEvent.sequence,
						excerpt: sql<string>`substr(${body},max(1,${position}-45),240)`,
					})
					.from(sessionEvent)
					.innerJoin(agentSession, eq(sessionEvent.sessionId, agentSession.id))
					.innerJoin(workspace, eq(agentSession.workspaceId, workspace.id))
					.where(
						and(
							eq(workspace.status, "active"),
							inArray(sessionEvent.type, ["user.message", "message.completed"]),
							gt(position, 0),
						),
					)
					.orderBy(desc(sessionEvent.createdAt), desc(sessionEvent.sequence))
					.limit(40),
			);
		});
		const history = Effect.fn("SessionService.history")(function* (
			sessionId: string,
			beforeSequence: number | null,
			limit: number,
		) {
			yield* getRow(sessionId);
			const rows = yield* database.query((db) =>
				db
					.select()
					.from(sessionEvent)
					.where(
						and(
							eq(sessionEvent.sessionId, sessionId),
							beforeSequence === null ? undefined : lt(sessionEvent.sequence, beforeSequence),
						),
					)
					.orderBy(desc(sessionEvent.sequence))
					.limit(limit),
			);
			return yield* toSessionEvents(rows.reverse());
		});

		const historyPage = (sessionId: string, afterSequence: number) =>
			database
				.query((db) =>
					db
						.select()
						.from(sessionEvent)
						.where(and(eq(sessionEvent.sessionId, sessionId), gt(sessionEvent.sequence, afterSequence)))
						.orderBy(asc(sessionEvent.sequence))
						.limit(HISTORY_PAGE_SIZE),
				)
				.pipe(
					Effect.flatMap((rows) =>
						toSessionEvents(rows).pipe(
							Effect.map(
								(page) =>
									[
										page,
										rows.length === HISTORY_PAGE_SIZE
											? Option.some(rows[rows.length - 1]?.sequence ?? afterSequence)
											: Option.none<number>(),
									] as const,
							),
						),
					),
				);

		// Live events are buffered from the start, then stored history is paged, then the text streamed so far
		// is sent, then the buffer drains with already-sent sequences skipped. That leaves no gap and no duplicate.
		const subscribe = (sessionId: string, afterSequence: number) =>
			Stream.unwrap(
				Effect.gen(function* () {
					yield* getRow(sessionId);
					const { subscription, streamed } = yield* liveLock.withPermit(
						Effect.map(PubSub.subscribe(events), (subscription) => ({
							subscription,
							streamed: [...(runtimes.get(sessionId)?.streamed.values() ?? [])],
						})),
					);
					const snapshotAt = yield* nowIso;
					const buffer = yield* Queue.unbounded<Published, ResubscribeRequiredError | Cause.Done>();
					let bufferedBytes = 0;
					let lastSequence = afterSequence;

					yield* PubSub.take(subscription).pipe(
						Effect.flatMap((published) => {
							if (published.event.sessionId !== sessionId) return Effect.succeed(true);
							const full =
								Queue.sizeUnsafe(buffer) >= SUBSCRIBER_MAX_EVENTS ||
								bufferedBytes + published.bytes > SUBSCRIBER_MAX_BYTES;
							if (full) {
								// The stream below replaces lastSequence with what the client actually got.
								return Effect.as(Queue.fail(buffer, new ResubscribeRequiredError({ lastSequence })), false);
							}
							bufferedBytes += published.bytes;
							return Queue.offer(buffer, published);
						}),
						Effect.repeat({ while: (keepGoing) => keepGoing }),
						Effect.forkScoped,
					);

					const history = Stream.paginate(afterSequence, (cursor) => historyPage(sessionId, cursor));
					const live = Stream.fromQueue(buffer).pipe(
						Stream.map((published) => {
							bufferedBytes -= published.bytes;
							return published.event;
						}),
					);
					// After history, so a snapshot item takes its place below the stored events before it.
					const snapshot = Stream.fromIterable(
						streamed.map(
							({ type, itemId, text, cut }) =>
								new SessionEvent({
									sessionId,
									sequence: null,
									event: { type, itemId, text: cut ? `…${text}` : text, snapshot: true },
									createdAt: snapshotAt,
								}),
						),
					);
					return history.pipe(Stream.concat(snapshot), Stream.concat(live)).pipe(
						Stream.filter((event) => {
							if (event.sequence === null) return true;
							if (event.sequence <= lastSequence) return false;
							lastSequence = event.sequence;
							return true;
						}),
						Stream.catchTag("ResubscribeRequiredError", () =>
							Stream.fail(new ResubscribeRequiredError({ lastSequence })),
						),
					);
				}),
			);

		// Subscribed before the snapshot is read, so a change made while a client loads is never lost. A change
		// read in the snapshot can also come through the subscription, so clients keep the newest updatedAt.
		const activeSessions = database
			.query((db) =>
				db
					.select({ session: agentSession })
					.from(agentSession)
					.innerJoin(workspace, eq(agentSession.workspaceId, workspace.id))
					.where(eq(workspace.status, "active"))
					.orderBy(asc(agentSession.createdAt)),
			)
			.pipe(Effect.map((rows) => rows.map((row) => toSession(row.session))));
		const watch = Stream.unwrap(
			Effect.gen(function* () {
				const subscription = yield* PubSub.subscribe(sessionChanges);
				// Only each session's newest change waits for a client that reads slowly, so one that stops
				// reading holds a session per chat, not every change since.
				const latest = new Map<string, AgentSession>();
				const changed = yield* Queue.sliding<void>(1);
				yield* PubSub.take(subscription).pipe(
					Effect.flatMap((session) => {
						// A quiet change publishes the row as it read it, which a stored change can overtake.
						if (session.updatedAt < (latest.get(session.id)?.updatedAt ?? "")) return Effect.void;
						latest.delete(session.id);
						latest.set(session.id, session);
						return Queue.offer(changed, undefined);
					}),
					Effect.forever,
					Effect.forkScoped,
				);
				const changes = Stream.fromQueue(changed).pipe(
					Stream.flatMap(() => {
						const batch = [...latest.values()];
						latest.clear();
						return Stream.fromIterable(batch);
					}),
				);
				const rows = yield* activeSessions;
				return Stream.concat(Stream.fromIterable(rows), changes);
			}),
		);

		// Never populate the current cache from a probe that finished after a login change.
		const modelsOf = (
			kind: AgentKind,
			auth: AgentAuth,
			instance = profileId(kind, auth.mode),
			timeoutMessage = "Model discovery timed out.",
		) => {
			// Image validation also reads the catalog, outside discovery and startup.
			const list = Effect.flatMap(AgentProbeSettings, ({ timeout }) =>
				adapters[kind].listModels(auth).pipe(
					Effect.timeout(timeout),
					Effect.mapError((cause) =>
						cause._tag === "TimeoutError" ? new AgentProcessError({ message: timeoutMessage, cause }) : cause,
					),
				),
			);
			if (auth.mode === "apiKey") return list;
			const generation = generations.get(kind) ?? 0;
			const key = `${instance}:${generation}`;
			const cached = modelCache.get(key);
			if (cached !== undefined) return Effect.succeed(cached);
			return list.pipe(
				Effect.tap((models) =>
					Effect.sync(() => {
						if ((generations.get(kind) ?? 0) === generation) modelCache.set(key, models);
					}),
				),
			);
		};

		const agentInfo = Effect.fnUntraced(function* (kind: AgentKind, profile?: RegistryView["instances"][number]) {
			const adapter = adapters[kind];
			const authMode = profile?.billing ?? (yield* authModeOf(kind));
			const hasApiKey = authMode === "apiKey" && (yield* readSetting(keySetting(kind))) === "yes";
			const { timeout } = yield* AgentProbeSettings;
			const timeoutMessage = "The agent did not answer in time. Try again.";
			// Also run in API key mode: it is what finds a missing or mismatched CLI.
			// Discovery uses the CLI without injecting a secret. Its login never establishes API key readiness.
			const id = profile?.id ?? profileId(kind, authMode);
			// Registry storage errors are logged at the SQL and decoding boundaries. Discovery can still show other profiles.
			const view =
				profile ??
				(yield* registry
					.list({ version: 2, projectId: null })
					.pipe(Effect.orElseSucceed(() => undefined)))?.instances.find((p) => p.id === id);
			const profileDir = named(id) ? yield* privateHome(id).pipe(Effect.option) : undefined;
			if (!view || (profileDir && Option.isNone(profileDir)))
				return new AgentInfo({
					kind,
					providerInstanceId: id,
					availability: { status: "unknown", message: "Private profile unavailable." },
					capabilities: adapter.capabilities,
					authModes: ["subscription"],
					authMode,
					models: [],
					defaultModel: "",
				});
			const probeAuth = { mode: "subscription", ...(profileDir ? { profileDir: profileDir.value } : {}) } as const;
			const auth = yield* adapter.checkAuth(probeAuth).pipe(
				Effect.timeout(timeout),
				Effect.mapError((cause) =>
					cause._tag === "TimeoutError" ? new AgentProcessError({ message: timeoutMessage, cause }) : cause,
				),
				Effect.result,
			);
			if (Result.isFailure(auth))
				yield* Effect.logWarning("Could not check agent sign-in", auth.failure).pipe(
					Effect.annotateLogs({ agent: kind }),
				);
			const identity =
				authMode === "subscription" && Result.isSuccess(auth) && auth.success.status === "loggedIn"
					? identityOf(auth.success)
					: null;
			if (view && identity) {
				const unchanged = yield* registry
					.observe(id, view.authEpoch, identity)
					.pipe(
						Effect.catch((cause) =>
							Effect.logWarning("Could not verify the provider identity", cause).pipe(Effect.as(false)),
						),
					);
				if (!unchanged) forgetModels(kind);
			}
			const listed = yield* Effect.result(modelsOf(kind, probeAuth, id, timeoutMessage));
			if (Result.isFailure(listed)) {
				yield* Effect.logWarning("Could not list agent models, showing none", listed.failure).pipe(
					Effect.annotateLogs({ agent: kind }),
				);
			}
			const probeError = [auth, listed]
				.flatMap((result) => (result._tag === "Failure" ? [result.failure] : []))
				.find((error) => authMode !== "apiKey" || error._tag !== "AgentAuthError");
			const availability: AgentAvailability =
				authMode === "apiKey" && deniedKeys.has(kind)
					? { status: "unknown", message: deniedMessage }
					: probeError
						? toAvailability(probeError)
						: authMode === "apiKey"
							? hasApiKey
								? { status: "ready", account: null }
								: { status: "needsApiKey" }
							: Result.isFailure(auth)
								? toAvailability(auth.failure)
								: fromAuthStatus(auth.success);
			const usage =
				Result.isSuccess(auth) && auth.success.status === "loggedIn" ? auth.success.usageWindows : undefined;
			// Codex answers with the account's windows, which may have opened early.
			const account = `${id}@${view?.authEpoch ?? 0}`;
			for (const window of usage ?? []) yield* limits.record(account, window);
			return new AgentInfo({
				kind,
				...(profile ? { providerInstanceId: id } : {}),
				...(authMode === "subscription" && availability.status === "ready" && !availability.payPerUse
					? { usageWindows: usage ?? (yield* limits.windows(account)) }
					: {}),
				availability,
				capabilities: adapter.capabilities,
				authModes: named(id) ? ["subscription"] : adapter.authModes,
				authMode,
				...(Result.isSuccess(listed) ? listed.success : { models: [], defaultModel: "" }),
			});
		});

		const listAgents = Effect.forEach(AgentKind.literals, (kind) => agentInfo(kind), {
			concurrency: "unbounded",
		}).pipe(Effect.withSpan("SessionService.listAgents"));

		const setApiKey = (agent: AgentKind, apiKey: Redacted.Redacted<string>) =>
			credentials
				.set(agent, apiKey)
				.pipe(
					Effect.andThen(rememberKey(agent, true)),
					Effect.andThen(registry.rotate(agent, "apiKey")),
					Effect.asVoid,
				);
		const removeApiKey = (agent: AgentKind) =>
			credentials
				.remove(agent)
				.pipe(
					Effect.andThen(rememberKey(agent, false)),
					Effect.andThen(registry.rotate(agent, "apiKey")),
					Effect.asVoid,
				);

		// The requests a restart left open are cancelled and the turn it cut off ends, as when a process ends.
		const closeCutOffHistory = Effect.fnUntraced(function* (sessionId: string) {
			const rows = yield* database.query((db) =>
				db
					.select({ payload: sessionEvent.payload })
					.from(sessionEvent)
					.where(and(eq(sessionEvent.sessionId, sessionId), inArray(sessionEvent.type, [...requestEventTypes])))
					.orderBy(asc(sessionEvent.sequence)),
			);
			const open = new Map<string, Cancellation>();
			for (const row of rows) {
				const event = decodeEventOption(row.payload);
				if (Option.isNone(event) || !("requestId" in event.value)) continue;
				const cancellation = cancellationOf(event.value);
				if (cancellation === undefined) open.delete(event.value.requestId);
				else open.set(event.value.requestId, cancellation);
			}
			const closing: Array<AgentEvent> = [
				...open.values(),
				{ type: "turn.completed", turnId: yield* newId, result: { status: "interrupted" } },
			];
			// With its status, so a crash before both are written leaves the session to close on the next start.
			yield* insertEvents(sessionId, yield* nextSequenceOf(sessionId), closing, yield* nowIso, {
				status: "interrupted",
				limitPause: null,
			});
		}, Effect.provide(services));

		// Startup recovery: a restart cut off every turn that was running or waiting for an approval. A paused chat
		// whose history has no message since the limit may or may not have sent one, so it never continues by itself.
		const recoverSessions = Effect.gen(function* () {
			const cutOff = yield* database.query((db) =>
				db
					.select({ id: agentSession.id, limitPause: agentSession.limitPause })
					.from(agentSession)
					.where(
						or(
							inArray(agentSession.status, ["running", "awaitingApproval"]),
							sql`${pauseField("state")} = 'continuing'`,
						),
					),
			);
			yield* Effect.forEach(
				cutOff,
				({ id, limitPause }) =>
					Effect.gen(function* () {
						if (limitPause === null || (yield* messageArrived(id))) return yield* closeCutOffHistory(id);
						// A turn that ended at the limit just before the crash sent nothing since, so its pause stands.
						const state = limitPause.state === "continuing" ? "uncertain" : limitPause.state;
						yield* updateSession(id, { status: "failed", limitPause: { ...limitPause, state } });
					}),
				{ discard: true },
			);
			if (cutOff.length > 0) {
				yield* Effect.logInfo("Marked sessions cut off by a restart as interrupted").pipe(
					Effect.annotateLogs({ count: cutOff.length }),
				);
			}
		});
		yield* recoverSessions;

		// Stop the idle sweep first, then release every remaining runtime while consumers can still save events.
		yield* Effect.addFinalizer(() => stopRuntimes(() => true));
		yield* stopExpiredRuntimes.pipe(
			Effect.andThen(noticeQuietRuntimes),
			Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)),
			Effect.forkScoped,
		);

		const continueByItself = Effect.fn("SessionService.continueByItself")(
			function* (row: SessionRow) {
				const bound = yield* verifyBinding(row).pipe(
					Effect.as(true),
					Effect.catchTag("AgentUnavailableError", (cause) =>
						Effect.logWarning("Not continuing a paused chat, its account changed or is turned off", cause).pipe(
							Effect.as(false),
						),
					),
				);
				// Another account never takes over, so the chat stops offering to continue by itself.
				if (!bound) return yield* setContinueAtReset(row.id, false);
				yield* workspaceLock.starting(row.workspaceId, continuePaused(row.id, row.limitPause?.resetsAt ?? ""));
				yield* Effect.logInfo("Continued a chat after its usage limit reset");
			},
			Effect.timeout(CONTINUE_TIMEOUT),
			// Turned off, continued or removed since it was picked.
			Effect.catchTag(["SessionNotPausedError", "SessionNotFoundError"], () => Effect.void),
			Effect.catch((cause) => Effect.logWarning("Could not continue a chat after its usage limit reset", cause)),
			(effect, row) => Effect.annotateLogs(effect, { sessionId: row.id }),
		);

		// When an account or a chat may be tried next, by its key or ID.
		const notBefore = new Map<string, number>();
		// Continues the first chat that is due and returns 0, or returns how long to wait.
		const continueNextDue = Effect.gen(function* () {
			const waiting = yield* database.query((db) =>
				db
					.select({ session: agentSession })
					.from(agentSession)
					.innerJoin(workspace, eq(agentSession.workspaceId, workspace.id))
					.where(and(eq(workspace.status, "active"), continuesByItself))
					.orderBy(asc(pauseField("resetsAt"))),
			);
			const now = yield* Clock.currentTimeMillis;
			for (const [key, time] of notBefore) if (time <= now) notBefore.delete(key);
			let wait = CONTINUE_RECHECK;
			for (const { session: row } of waiting) {
				const account = accountOf(row);
				const resets = [row.limitPause?.resetsAt, yield* limits.blockedUntil(account, row.model)];
				const due = Math.max(
					...resets.map((reset) => (reset ? Date.parse(reset) + RESET_MARGIN : 0)),
					notBefore.get(account) ?? 0,
					notBefore.get(row.id) ?? 0,
				);
				if (due > now) {
					wait = Math.min(wait, due - now);
					continue;
				}
				notBefore.set(account, now + CONTINUE_SPACING);
				notBefore.set(row.id, now + CONTINUE_RETRY);
				yield* continueByItself(row);
				return 0;
			}
			return wait;
		});
		yield* continueNextDue.pipe(
			Effect.catchTag("LocalDatabaseError", (cause) =>
				Effect.logError("Could not look for chats to continue, trying again in a minute", cause).pipe(
					Effect.as(CONTINUE_RECHECK),
				),
			),
			Effect.flatMap((wait) =>
				wait === 0 ? Effect.void : Queue.take(pausesChanged).pipe(Effect.timeoutOption(wait), Effect.asVoid),
			),
			Effect.forever,
			Effect.forkScoped,
		);

		// A running agent keeps the project settings and full access it started with, so losing trust stops it.
		// The next message starts it again as untrusted.
		const stopProject = Effect.fnUntraced(
			function* (projectId: string) {
				const rows = yield* database.query((db) =>
					db.select({ id: workspace.id }).from(workspace).where(eq(workspace.projectId, projectId)),
				);
				const workspaceIds = new Set(rows.map(({ id }) => id));
				yield* stopRuntimes((runtime) => workspaceIds.has(runtime.workspaceId));
			},
			Effect.catchTag("LocalDatabaseError", (error) =>
				Effect.logError("Could not stop the agents of a project that lost its trust", error),
			),
		);
		yield* projects.trustRevoked.pipe(Stream.runForEach(stopProject), Effect.forkScoped);

		return {
			providerCli: ({ agent, updateFrom }: { agent: AgentKind; updateFrom: string | null }) =>
				maintenance
					.check(agent, updateFrom, () => [...runtimes.values()].some((runtime) => runtime.agent === agent))
					.pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								if (updateFrom) forgetModels(agent);
							}),
						),
					),
			profileAgents: (view: RegistryView) =>
				Effect.gen(function* () {
					const active = yield* listAgents;
					const extra = yield* Effect.forEach(
						view.instances.filter((p) => named(p.id)),
						(p) => agentInfo(p.agent, p),
						{ concurrency: "unbounded" },
					);
					return [...active, ...extra];
				}),

			registry,
			listAgents,
			setApiKey,
			setAuthMode,
			startLogin,
			signOut,
			submitLoginCode,
			removeApiKey,
			// Both can start work in the workspace, so neither may race an archive of it.
			fork: (id: string, before: string | null) =>
				Effect.flatMap(getRow(id), (row) => workspaceLock.starting(row.workspaceId, fork(row, before))),
			authModeOf,
			billingOf,
			create: (...args: Parameters<typeof create>) => workspaceLock.starting(args[0].workspaceId, create(...args)),
			list,
			findSession: (workspaceId: string, id: string) =>
				getRow(id).pipe(
					Effect.map((row) => (row.workspaceId === workspaceId ? toSession(row) : undefined)),
					Effect.catchTag("SessionNotFoundError", () => Effect.succeed(undefined)),
				),
			rename,
			updateSettings,
			changeQueuedMessage: (
				sessionId: string,
				id: string,
				change: Parameters<AgentSessionHandle["changeQueuedMessage"]>[1],
			) =>
				withProcessLock(
					sessionId,
					Effect.gen(function* () {
						const runtime = runtimes.get(sessionId);
						if (!runtime || runtime.ending) return "missing" as const;
						const result = yield* runtime.handle
							.changeQueuedMessage(id, change)
							.pipe(Effect.catch(unavailableAfterFailure(runtime.agent)));
						if (result === "steered" || result === "deleted" || result === "uncertain") {
							runtime.outstanding = Math.max(0, runtime.outstanding - 1);
							if (result === "deleted" && runtime.outstanding === 0) yield* pauseIfUnsent(sessionId);
							yield* refreshStatus(runtime);
						}
						return result;
					}).pipe(Effect.uninterruptible),
				),
			sendMessage: (...args: Parameters<typeof sendMessage>) =>
				Effect.flatMap(getRow(args[0]), (row) => workspaceLock.starting(row.workspaceId, sendMessage(...args))),
			// Continue now. It can start the agent, so like sendMessage it may not race an archive.
			continueAfterLimit: (sessionId: string) =>
				Effect.flatMap(getRow(sessionId), (row) =>
					workspaceLock.starting(row.workspaceId, continuePaused(sessionId, undefined)),
				),
			setContinueAtReset,
			clearLimitPause,
			steerMessage: (...args: Parameters<typeof steerMessage>) =>
				Effect.flatMap(getRow(args[0]), (row) => workspaceLock.starting(row.workspaceId, steerMessage(...args))),
			// It can start the agent, so like sendMessage it may not race an archive.
			listCommands: (sessionId: string) =>
				Effect.flatMap(getRow(sessionId), (row) => workspaceLock.starting(row.workspaceId, listCommands(sessionId))),
			previewRevert,
			// It rewrites the workspace's files, so it may not race an archive of it, or a send from another chat.
			revertToMessage: (sessionId: string, messageId: string) =>
				Effect.flatMap(getRow(sessionId), (row) =>
					workspaceLock.rewriting(row.workspaceId, revertToMessage(sessionId, messageId)),
				),
			respondToApproval,
			// It can send the next message, so like sendMessage it may not race an archive.
			respondToPlan: (...args: Parameters<typeof respondToPlan>) =>
				Effect.flatMap(getRow(args[0]), (row) => workspaceLock.starting(row.workspaceId, respondToPlan(...args))),
			answerQuestion,
			interrupt,
			stop,
			stopWorkspace,
			deleteWorkspaceAttachments,
			getAttachment,
			searchConversations,
			history,
			subscribe,
			activeSessions,
			watch,
			watchLogins: Stream.fromPubSub(agentLogins),
		};
	}),
}) {
	static readonly layer = Layer.effect(SessionService, SessionService.make);
}
