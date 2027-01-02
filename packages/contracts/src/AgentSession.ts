import { Schema } from "effect";

export const AgentKind = Schema.Literals(["claude", "codex"]);
export type AgentKind = typeof AgentKind.Type;

export const AgentAuthMode = Schema.Literals(["subscription", "apiKey"]);
export type AgentAuthMode = typeof AgentAuthMode.Type;

// How much the agent may do without asking, from least to most. Each agent offers its own subset
// (AgentCapabilities.modes) and maps it onto its own permission settings.
export const AgentMode = Schema.Literals(["readOnly", "plan", "ask", "acceptEdits", "auto", "fullAccess"]);
export type AgentMode = typeof AgentMode.Type;

// Agent sessions are not jobs, so they keep their own union.
export const AgentSessionStatus = Schema.Literals(["idle", "running", "awaitingApproval", "interrupted", "failed"]);
export type AgentSessionStatus = typeof AgentSessionStatus.Type;

// A chat whose last turn hit a plan usage limit. It keeps its files and can continue once the limit resets.
export const LimitPause = Schema.Struct({
	// When the turn hit the limit, which tells this pause from a later one with the same reset.
	since: Schema.String,
	// Null when the provider gave no reset time, so nothing can continue by itself.
	resetsAt: Schema.NullOr(Schema.String),
	continueAtReset: Schema.Boolean,
	// "continuing" from just before a message goes out until its turn ends. "uncertain" when a crash in between
	// leaves it unknown whether the message arrived.
	state: Schema.Literals(["waiting", "continuing", "uncertain"]),
	// Times it tried to continue by itself since a turn last completed. A try that could not be sent counts too, so
	// an agent that will not start is not retried forever.
	continued: Schema.Int,
});
export type LimitPause = typeof LimitPause.Type;
// A chat that waits for the user can rest forever, so only one that is going to continue counts as busy.
export const continuesLater = (pause: LimitPause | null | undefined) =>
	!!pause && (pause.state === "continuing" || (pause.state === "waiting" && pause.continueAtReset && !!pause.resetsAt));

// An agent that has sent nothing for a while during a running turn. Live only: it is never stored, and the next
// event takes it away. Silence does not prove that the agent is stuck.
export const QuietAgent = Schema.Struct({
	// When the agent last sent anything.
	since: Schema.String,
	// Whether a command is still running, since a long build or test is normal.
	command: Schema.Boolean,
});
export type QuietAgent = typeof QuietAgent.Type;

export class AgentSession extends Schema.Class<AgentSession>("AgentSession")({
	id: Schema.String,
	workspaceId: Schema.String,
	agent: AgentKind,
	model: Schema.String,
	nativeSessionId: Schema.NullOr(Schema.String),
	providerInstanceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	authMode: AgentAuthMode,
	mode: AgentMode,
	// Effort names differ per agent and model, so they come from AgentModel.efforts.
	effort: Schema.NullOr(Schema.String),
	status: AgentSessionStatus,
	title: Schema.NullOr(Schema.String),
	limitPause: Schema.optionalKey(Schema.NullOr(LimitPause)),
	quiet: Schema.optionalKey(QuietAgent),
	createdAt: Schema.String,
	updatedAt: Schema.String,
}) {}

// A command the user can start a message with. The name includes its prefix, "/review" for
// Claude Code or "$skill" for a Codex skill, and is sent as typed.
export const AgentCommand = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	argumentHint: Schema.NullOr(Schema.String),
});
export type AgentCommand = typeof AgentCommand.Type;

export const AgentModel = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	description: Schema.String,
	efforts: Schema.Array(Schema.String),
	defaultEffort: Schema.NullOr(Schema.String),
	contextWindow: Schema.NullOr(Schema.Int),
	supportsImages: Schema.Boolean,
});
export type AgentModel = typeof AgentModel.Type;

export const AgentCapabilities = Schema.Struct({
	resume: Schema.Boolean,
	interrupt: Schema.Boolean,
	fileChangeApprovals: Schema.Boolean,
	mcpApprovals: Schema.Boolean,
	steerWhileRunning: Schema.Boolean,
	// The modes the user may pick, the default first.
	modes: Schema.Array(AgentMode),
});
export type AgentCapabilities = typeof AgentCapabilities.Type;

export const AgentAvailability = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("ready"),
		plan: Schema.optionalKey(Schema.String),
		// The signed-in account bills each request, as an Anthropic Console account does, so it has no plan or plan limits.
		payPerUse: Schema.optionalKey(Schema.Boolean),
		account: Schema.NullOr(Schema.String),
	}),
	Schema.Struct({ status: Schema.Literal("needsApiKey") }),
	Schema.Struct({ status: Schema.Literal("loggedOut") }),
	Schema.Struct({ status: Schema.Literal("notInstalled") }),
	Schema.Struct({ status: Schema.Literal("versionMismatch"), expected: Schema.String, actual: Schema.String }),
	Schema.Struct({ status: Schema.Literal("unknown"), message: Schema.String }),
]);
export type AgentAvailability = typeof AgentAvailability.Type;

// Which of an agent's own sign-ins to run: a Claude subscription, an Anthropic Console account that pays per use, or
// an organization's single sign-on.
export const AgentLoginMethod = Schema.Literals(["claudeai", "console", "sso"]);
export type AgentLoginMethod = typeof AgentLoginMethod.Type;

// How an agent's own sign-in or sign-out ended. Why one failed stays in the daemon's logs.
export const AgentLoginResult = Schema.Struct({
	agent: AgentKind,
	// Without it the result is a sign-in's.
	action: Schema.optionalKey(Schema.Literals(["signIn", "signOut"])),
	success: Schema.Boolean,
});
export type AgentLoginResult = typeof AgentLoginResult.Type;

export const UsageWindow = Schema.Struct({
	window: Schema.String,
	usedPercent: Schema.NullOr(Schema.Number),
	resetsAt: Schema.NullOr(Schema.String),
	status: Schema.Literals(["allowed", "warning", "rejected"]),
	// Part of the model ids this window counts, such as "opus". Without it the window counts every model.
	model: Schema.optionalKey(Schema.String),
});
export type UsageWindow = typeof UsageWindow.Type;
export class AgentInfo extends Schema.Class<AgentInfo>("AgentInfo")({
	providerInstanceId: Schema.optionalKey(Schema.String),
	usageWindows: Schema.optionalKey(Schema.Array(UsageWindow)),
	kind: AgentKind,
	availability: AgentAvailability,
	capabilities: AgentCapabilities,
	// The modes the user may pick.
	authModes: Schema.Array(AgentAuthMode),
	authMode: AgentAuthMode,
	models: Schema.Array(AgentModel),
	defaultModel: Schema.String,
}) {}

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()("SessionNotFoundError", {
	sessionId: Schema.String,
}) {
	override get message() {
		return "This chat no longer exists. Refresh the chat list.";
	}
}

// Nothing to continue or change: the chat has no usage limit pause, or its agent is already working again.
export class SessionNotPausedError extends Schema.TaggedError<SessionNotPausedError>()("SessionNotPausedError", {
	sessionId: Schema.String,
	reason: Schema.Literals(["notPaused", "running"]),
}) {
	override get message() {
		return this.reason === "running"
			? "This chat is already running again."
			: "This chat is not paused by a usage limit.";
	}
}

export class ProviderChangeError extends Schema.TaggedError<ProviderChangeError>()("ProviderChangeError", {
	message: Schema.String,
}) {}

// Retryable: a turn is running and the message queue is full.
export class SessionBusyError extends Schema.TaggedError<SessionBusyError>()("SessionBusyError", {
	queued: Schema.Int,
}) {
	override get message() {
		return `The agent is busy and ${this.queued} message(s) are already queued. Wait for the turn to finish.`;
	}
}

export class ApprovalNotFoundError extends Schema.TaggedError<ApprovalNotFoundError>()("ApprovalNotFoundError", {
	requestId: Schema.String,
}) {
	override get message() {
		return "This approval request was already answered or has expired.";
	}
}

export class PlanNotFoundError extends Schema.TaggedError<PlanNotFoundError>()("PlanNotFoundError", {
	requestId: Schema.String,
}) {
	override get message() {
		return "This plan was already answered, or its turn was stopped. Ask the agent for a new plan.";
	}
}

export class QuestionNotFoundError extends Schema.TaggedError<QuestionNotFoundError>()("QuestionNotFoundError", {
	requestId: Schema.String,
}) {
	override get message() {
		return "These questions were already answered, or their turn was stopped.";
	}
}

export class AgentUnavailableError extends Schema.TaggedError<AgentUnavailableError>()("AgentUnavailableError", {
	agent: AgentKind,
	availability: AgentAvailability,
}) {
	override get message() {
		const name = this.agent === "claude" ? "Claude Code" : "Codex";
		switch (this.availability.status) {
			case "needsApiKey":
				return `${name} needs an API key. Add one in Settings.`;
			case "loggedOut":
				return `${name} is not signed in. Sign in with its CLI, then try again.`;
			case "notInstalled":
				return `${name} is not installed. Install it, then try again.`;
			case "versionMismatch":
				return `${name} ${this.availability.actual} is installed, but Octopus needs ${this.availability.expected} or newer.`;
			case "unknown":
				return `${name} could not start: ${this.availability.message}`;
		}
		return `${name} could not start. Try again.`;
	}
}

// The subscriber fell too far behind the live stream. Subscribe again from lastSequence.
export class ResubscribeRequiredError extends Schema.TaggedError<ResubscribeRequiredError>()(
	"ResubscribeRequiredError",
	{ lastSequence: Schema.Int },
) {
	override get message() {
		return "The chat fell behind and is reloading.";
	}
}

export const ImageMediaType = Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export type ImageMediaType = typeof ImageMediaType.Type;

// 5 MB of image data as base64.
export const MAX_IMAGE_BASE64_LENGTH = 7_000_000;
export const MAX_IMAGES_PER_MESSAGE = 10;

export const ImageData = Schema.Struct({
	mediaType: ImageMediaType,
	base64: Schema.String.check(Schema.isMaxLength(MAX_IMAGE_BASE64_LENGTH)),
});
export type ImageData = typeof ImageData.Type;

export class AttachmentNotFoundError extends Schema.TaggedError<AttachmentNotFoundError>()("AttachmentNotFoundError", {
	attachmentId: Schema.String,
}) {
	override get message() {
		return "This image is no longer available.";
	}
}

export class ImagesNotSupportedError extends Schema.TaggedError<ImagesNotSupportedError>()("ImagesNotSupportedError", {
	model: Schema.String,
}) {
	override get message() {
		return `${this.model} cannot read images. Pick another model or send text only.`;
	}
}

export class AuthModeNotAllowedError extends Schema.TaggedError<AuthModeNotAllowedError>()("AuthModeNotAllowedError", {
	agent: AgentKind,
	mode: AgentAuthMode,
}) {
	override get message() {
		const name = this.agent === "claude" ? "Claude Code" : "Codex";
		return `${name} cannot use ${this.mode} sign-in here.`;
	}
}

export class LoginMethodNotSupportedError extends Schema.TaggedError<LoginMethodNotSupportedError>()(
	"LoginMethodNotSupportedError",
	{ agent: AgentKind, method: AgentLoginMethod },
) {
	override get message() {
		const name = this.agent === "claude" ? "Claude Code" : "Codex";
		return `${name} does not offer this sign-in method.`;
	}
}

// Signing out would cut off running turns. Wait for them, or sign out with stopRunning.
export class AccountInUseError extends Schema.TaggedError<AccountInUseError>()("AccountInUseError", {
	agent: AgentKind,
	providerInstanceId: Schema.String,
	running: Schema.Int,
}) {
	override get message() {
		return `${this.running} running chat(s) use this account. Wait for them to finish, or stop them to sign out.`;
	}
}

// Full access runs commands and edits without asking, so a project's own files must not be able to start it.
const modeRefusals = {
	notOffered: "This agent does not offer that mode.",
	untrustedProject: "Full access runs commands without asking. Trust the project first, then choose it again.",
	fork: "Full access is off for a pull request from a fork, since anyone can write its code. Pick another mode.",
} as const;

export class ModeNotAllowedError extends Schema.TaggedError<ModeNotAllowedError>()("ModeNotAllowedError", {
	agent: AgentKind,
	mode: AgentMode,
	reason: Schema.Literals(["notOffered", "untrustedProject", "fork"]),
}) {
	override get message() {
		return modeRefusals[this.reason];
	}
}

// A sign-in code arrived with no sign-in waiting for one: it finished, timed out or was never started.
export class LoginNotPendingError extends Schema.TaggedError<LoginNotPendingError>()("LoginNotPendingError", {
	agent: AgentKind,
}) {
	override get message() {
		return "No sign-in is waiting for a code. Start the sign-in again.";
	}
}
