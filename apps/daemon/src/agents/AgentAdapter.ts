import {
	type AgentAuthMode,
	type AgentCapabilities,
	type AgentCommand,
	type AgentInfo,
	type ImageMediaType,
	AgentKind,
	AgentMode,
	type ApprovalNotFoundError,
	type QuestionNotFoundError,
	type PlanNotFoundError,
	type SessionBusyError,
} from "@repo/contracts/AgentSession";
import type { AgentEvent, ApprovalDecision, QuestionAnswers, PlanAnswer } from "@repo/contracts/AgentEvent";
import { type Effect, type Option, Schema, type Scope, type Stream } from "effect";
import { UsageWindow } from "@repo/contracts/AgentSession";
import type { TaskInvoke } from "./TaskTools.ts";
import { Context } from "effect";

export const LoginProfile = Context.Reference<{ id: string; dir: string } | undefined>("octopus/LoginProfile", {
	defaultValue: () => undefined,
});
export const StartSessionInput = Schema.Struct({
	cwd: Schema.String,
	model: Schema.String,
	// SessionService validates the model and effort against the bound catalog.
	effort: Schema.NullOr(Schema.String),
	mode: AgentMode,
	resumeId: Schema.optionalKey(Schema.String),
	// A repo's own agent settings can add hooks that run commands and allow rules that
	// skip approvals, so they load only when the user has trusted the project.
	trustProjectSettings: Schema.Boolean,
	// Subscription mode uses the CLI's own login. An API key is passed to the child process
	// as an environment variable and nowhere else.
	auth: Schema.Union([
		Schema.Struct({
			mode: Schema.Literal("subscription"),
			profileDir: Schema.optionalKey(Schema.String),
			// The CLI's login bills each request, so its limits are not a plan's.
			payPerUse: Schema.optionalKey(Schema.Boolean),
		}),
		Schema.Struct({
			mode: Schema.Literal("apiKey"),
			apiKey: Schema.Redacted(Schema.String),
		}),
	]),
});
export type StartSessionInput = typeof StartSessionInput.Type & { readonly taskInvoke?: TaskInvoke };
export type AgentAuth = StartSessionInput["auth"];

export const AgentAuthStatus = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("loggedIn"),
		usageWindows: Schema.optionalKey(Schema.Array(UsageWindow)),
		plan: Schema.optionalKey(Schema.String),
		payPerUse: Schema.optionalKey(Schema.Boolean),
		account: Schema.NullOr(Schema.String),
	}),
	Schema.Struct({ status: Schema.Literal("loggedOut") }),
	Schema.Struct({ status: Schema.Literal("unknown") }),
]);
export type AgentAuthStatus = typeof AgentAuthStatus.Type;

// Retryable: the agent process died or could not be reached, or the session is busy.
export class AgentProcessError extends Schema.TaggedError<AgentProcessError>()("AgentProcessError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

export class AgentNotInstalledError extends Schema.TaggedError<AgentNotInstalledError>()("AgentNotInstalledError", {
	executable: Schema.String,
}) {
	override get message() {
		return `Octopus could not find ${this.executable}. Install it, or add its folder to the PATH your login shell sets.`;
	}
}

export class AgentProtocolError extends Schema.TaggedError<AgentProtocolError>()("AgentProtocolError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

export class CodexVersionMismatchError extends Schema.TaggedError<CodexVersionMismatchError>()(
	"CodexVersionMismatchError",
	{ expected: Schema.String, actual: Schema.String },
) {
	override get message() {
		return `Octopus needs Codex ${this.expected} or newer, but the installed codex is ${this.actual || "an unknown version"}. Update Codex to use it with Octopus.`;
	}
}

// Permanent: the provider refused the credential, a revoked or wrong API key or an expired sign-in.
// Retrying cannot help, so the session stops and the user fixes the credential.
export class AgentAuthError extends Schema.TaggedError<AgentAuthError>()("AgentAuthError", {
	agent: AgentKind,
	cause: Schema.Defect(),
}) {
	override get message() {
		const name = this.agent === "claude" ? "Claude Code" : "Codex";
		return `${name} refused its credential. Update the API key or sign in again in Settings, then send your message again.`;
	}
}

export class ApprovalChoiceError extends Schema.TaggedError<ApprovalChoiceError>()("ApprovalChoiceError", {
	requestId: Schema.String,
	decision: Schema.String,
}) {}

export type AgentError =
	| AgentProcessError
	| AgentNotInstalledError
	| AgentProtocolError
	| CodexVersionMismatchError
	| AgentAuthError;

type SendMessageError = AgentError | SessionBusyError;
type ApprovalError = AgentError | ApprovalNotFoundError | ApprovalChoiceError;
type PlanError = AgentError | PlanNotFoundError | ApprovalChoiceError;

export type AgentModels = Pick<AgentInfo, "models" | "defaultModel">;

export interface SessionSettings {
	readonly model: string;
	readonly effort: string | null;
	readonly mode: AgentMode;
}

export interface UserImage {
	readonly id: string;
	readonly mediaType: ImageMediaType;
	readonly base64: string;
	// Where the daemon stored it, for agents that read images from disk.
	readonly path: string;
}

export interface UserMessage {
	// What was said before this agent took over the chat. It gets that once, with the first message that reaches it, so
	// every message carries it.
	readonly priorConversation?: string;
	readonly id: string;
	readonly text: string;
	readonly images: ReadonlyArray<UserImage>;
}

export interface AgentSessionHandle {
	// Waits until the agent reports its id, which may only happen after the first message.
	readonly nativeSessionId: Effect.Effect<string, AgentError>;
	readonly events: Stream.Stream<AgentEvent, AgentError>;
	// When the agent last sent anything during its running turn, in milliseconds. None between turns and while the
	// turn waits on the user's approval, plan or answer.
	readonly lastActivity: Effect.Effect<Option.Option<number>>;
	// Says whether the text went into the running turn or waits for its own turn.
	// beforeTurn runs just before the agent gets the message, once any turn ahead of it has ended. A queued message
	// is stored in history only then. discard runs instead when a stop or the session's end drops it unsent.
	sendMessage(
		message: UserMessage,
		options?: {
			readonly steer?: boolean;
			readonly beforeTurn?: Effect.Effect<void>;
			readonly authorize?: Effect.Effect<void, AgentProcessError>;
			readonly discard?: Effect.Effect<void>;
		},
	): Effect.Effect<"steered" | "queued", SendMessageError>;
	// Sends the text into the running turn and never queues it. "unavailable" means the agent did not get it: no turn
	// can take it, or one waits on the user, whose approval, plan or question it leaves open. "refused" means it takes
	// none during this turn. "uncertain" means it may have arrived. prepare runs just before the agent gets it, and its
	// failure means nothing was sent.
	steerMessage(
		message: UserMessage,
		prepare: Effect.Effect<void, AgentError>,
	): Effect.Effect<"steered" | "unavailable" | "refused" | "uncertain", AgentError>;
	changeQueuedMessage(
		id: string,
		change: { kind: "edit"; text: string } | { kind: "delete" | "steer" },
	): Effect.Effect<"edited" | "deleted" | "steered" | "missing" | "unavailable" | "uncertain", AgentError>;
	respondToApproval(requestId: string, decision: ApprovalDecision): Effect.Effect<void, ApprovalError>;
	// Returns the message the caller must send next, for an agent that waits for one after its plan.
	respondToPlan(requestId: string, answer: PlanAnswer): Effect.Effect<Option.Option<string>, PlanError>;
	answerQuestion(requestId: string, answers: QuestionAnswers): Effect.Effect<void, AgentError | QuestionNotFoundError>;
	// Drops the messages still waiting for their turn and returns them, oldest first. A stop calls it before
	// interrupt, so the messages are handed back even when the agent fails to stop.
	readonly dropQueued: Effect.Effect<ReadonlyArray<UserMessage>>;
	// Cancels pending approvals, plans and questions, then stops the running turn.
	readonly interrupt: Effect.Effect<void, AgentError>;
	// Applies from the next turn.
	updateSettings(settings: SessionSettings): Effect.Effect<void, AgentError>;
	readonly listCommands: Effect.Effect<ReadonlyArray<AgentCommand>, AgentError>;
}

export interface AgentAdapter {
	readonly kind: AgentKind;
	readonly capabilities: AgentCapabilities;
	// The auth modes the user may pick, the default first.
	readonly authModes: ReadonlyArray<AgentAuthMode>;
	// Both run with the auth a session would get, so an API key mode probe sees the user's key and a subscription
	// probe sees none.
	checkAuth(auth: AgentAuth): Effect.Effect<AgentAuthStatus, AgentError>;
	listModels(auth: AgentAuth): Effect.Effect<AgentModels, AgentError>;
	startSession(input: StartSessionInput): Effect.Effect<AgentSessionHandle, AgentError, Scope.Scope>;
}
