import {
	AccountInUseError,
	AgentCommand,
	AgentAuthMode,
	AgentInfo,
	AgentMode,
	AgentKind,
	AgentLoginMethod,
	AgentLoginResult,
	AttachmentNotFoundError,
	AuthModeNotAllowedError,
	ImageData,
	ImagesNotSupportedError,
	LoginMethodNotSupportedError,
	LoginNotPendingError,
	ModeNotAllowedError,
	MAX_IMAGES_PER_MESSAGE,
	AgentSession,
	AgentUnavailableError,
	ApprovalNotFoundError,
	PlanNotFoundError,
	QuestionNotFoundError,
	ResubscribeRequiredError,
	ProviderChangeError,
	SessionBusyError,
	SessionNotFoundError,
	SessionNotPausedError,
} from "./AgentSession.ts";
import { CheckpointChange, CheckpointNotFoundError, WorkspaceAgentsBusyError } from "./Checkpoint.ts";
import { ApprovalDecision, QuestionAnswers, PlanAnswer } from "./AgentEvent.ts";
import { WorkspaceArchivedError, WorkspaceNotFoundError } from "./Workspace.ts";
import { DaemonInternalError } from "./DaemonInternalError.ts";
import { RegistryError } from "./ProviderRegistry.ts";
import { SessionEvent } from "./SessionEvent.ts";
import { RequiresGitError } from "./Project.ts";
import { GitTimeoutError } from "./Git.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

export class SessionRpcs extends RpcGroup.make(
	Rpc.make("listAgents", {
		success: Schema.Array(AgentInfo),
		error: DaemonInternalError,
	}),
	// The key travels only over the local socket and is stored in the OS keychain.
	Rpc.make("setAgentApiKey", {
		payload: { agent: AgentKind, apiKey: Schema.Redacted(Schema.NonEmptyString) },
		error: Schema.Union([DaemonInternalError, RegistryError]),
	}),
	Rpc.make("removeAgentApiKey", {
		payload: { agent: AgentKind },
		error: Schema.Union([DaemonInternalError, RegistryError]),
	}),
	// Applies to new sessions only. Running sessions keep the credential they started with.
	Rpc.make("setAgentAuthMode", {
		payload: { agent: AgentKind, mode: AgentAuthMode },
		error: Schema.Union([AuthModeNotAllowedError, DaemonInternalError]),
	}),
	// Starts the agent's own sign-in (ChatGPT for Codex, claude.ai for Claude) and returns the URL to open.
	// The agent keeps the tokens. claude also opens the browser itself. Only Claude offers a choice of method.
	Rpc.make("startAgentLogin", {
		payload: {
			agent: AgentKind,
			providerInstanceId: Schema.optionalKey(Schema.String),
			method: Schema.optionalKey(AgentLoginMethod),
		},
		success: Schema.Struct({ authUrl: Schema.String }),
		error: Schema.Union([AuthModeNotAllowedError, LoginMethodNotSupportedError, DaemonInternalError]),
	}),
	// Signs one account out through its agent. Chats and their history stay, and a stored API key is never touched.
	// stopRunning stops the turns running on the account, which otherwise refuse the sign-out.
	Rpc.make("signOutAgent", {
		payload: {
			agent: AgentKind,
			providerInstanceId: Schema.optionalKey(Schema.String),
			stopRunning: Schema.optionalKey(Schema.Boolean),
		},
		error: Schema.Union([AuthModeNotAllowedError, AccountInUseError, RegistryError, DaemonInternalError]),
	}),
	// The code claude.ai shows when the browser cannot hand the sign-in back to claude by itself.
	Rpc.make("submitAgentLoginCode", {
		payload: {
			agent: AgentKind,
			providerInstanceId: Schema.optionalKey(Schema.String),
			code: Schema.Redacted(Schema.String),
		},
		error: Schema.Union([LoginNotPendingError, DaemonInternalError]),
	}),
	// How each sign-in from startAgentLogin and each sign-out ended, as it ends, so the client can refresh the agents
	// without asking.
	Rpc.make("watchAgentLogins", {
		success: AgentLoginResult,
		stream: true,
	}),
	// The agent process starts on the first message.
	Rpc.make("createSession", {
		payload: {
			providerInstanceId: Schema.optionalKey(Schema.NonEmptyString),
			workspaceId: Schema.String,
			agent: AgentKind,
			model: Schema.String,
			effort: Schema.NullOr(Schema.String),
		},
		success: AgentSession,
		error: Schema.Union([WorkspaceNotFoundError, AgentUnavailableError, DaemonInternalError]),
	}),
	Rpc.make("forkSession", {
		payload: { sessionId: Schema.String, beforeMessageId: Schema.NullOr(Schema.String) },
		success: AgentSession,
		error: Schema.Union([WorkspaceNotFoundError, SessionNotFoundError, DaemonInternalError]),
	}),
	Rpc.make("listActiveSessions", { success: Schema.Array(AgentSession), error: DaemonInternalError }),
	Rpc.make("listSessions", {
		payload: { workspaceId: Schema.String },
		success: Schema.Array(AgentSession),
		error: DaemonInternalError,
	}),
	Rpc.make("renameSession", {
		payload: { sessionId: Schema.String, title: Schema.String },
		success: AgentSession,
		error: Schema.Union([SessionNotFoundError, DaemonInternalError]),
	}),
	// Model and effort take effect from the next turn. A mode change reaches a running Claude turn at once.
	Rpc.make("updateSessionSettings", {
		payload: {
			sessionId: Schema.String,
			providerInstanceId: Schema.optional(Schema.String),
			expectedAgent: Schema.optional(AgentKind),
			agent: Schema.optional(AgentKind),
			model: Schema.String,
			effort: Schema.NullOr(Schema.String),
			mode: AgentMode,
		},
		success: AgentSession,
		error: Schema.Union([SessionNotFoundError, ProviderChangeError, ModeNotAllowedError, DaemonInternalError]),
	}),
	// steer sends the text into the running turn when the agent supports it, otherwise it queues.
	Rpc.make("changeQueuedMessage", {
		payload: {
			sessionId: Schema.String,
			messageId: Schema.String,
			change: Schema.Union([
				Schema.Struct({ kind: Schema.Literal("edit"), text: Schema.NonEmptyString }),
				Schema.Struct({ kind: Schema.Literal("delete") }),
				Schema.Struct({ kind: Schema.Literal("steer") }),
			]),
		},
		success: Schema.Literals(["edited", "deleted", "steered", "missing", "unavailable", "uncertain"]),
		error: Schema.Union([AgentUnavailableError, DaemonInternalError]),
	}),
	Rpc.make("sendMessage", {
		success: Schema.String,
		payload: {
			sessionId: Schema.String,
			text: Schema.String,
			images: Schema.Array(ImageData).check(Schema.isMaxLength(MAX_IMAGES_PER_MESSAGE)),
			steer: Schema.Boolean,
		},
		error: Schema.Union([
			SessionNotFoundError,
			SessionBusyError,
			AgentUnavailableError,
			ImagesNotSupportedError,
			WorkspaceArchivedError,
			DaemonInternalError,
		]),
	}),
	// Continue now: tells the agent of a chat paused by a usage limit to carry on, also before the limit resets.
	Rpc.make("continueSession", {
		payload: { sessionId: Schema.String },
		error: Schema.Union([
			SessionNotFoundError,
			SessionNotPausedError,
			SessionBusyError,
			AgentUnavailableError,
			ImagesNotSupportedError,
			WorkspaceArchivedError,
			DaemonInternalError,
		]),
	}),
	// Whether this paused chat continues by itself once its limit resets.
	Rpc.make("setContinueAtReset", {
		payload: { sessionId: Schema.String, enabled: Schema.Boolean },
		success: AgentSession,
		error: Schema.Union([SessionNotFoundError, SessionNotPausedError, DaemonInternalError]),
	}),
	// The choice a new pause starts with. Chats that are already paused keep theirs.
	Rpc.make("getContinueAfterLimits", { success: Schema.Boolean, error: DaemonInternalError }),
	Rpc.make("setContinueAfterLimits", { payload: { enabled: Schema.Boolean }, error: DaemonInternalError }),
	// What reverting to the checkpoint saved before a message would undo.
	Rpc.make("previewRevert", {
		payload: { sessionId: Schema.String, messageId: Schema.String },
		success: Schema.Array(CheckpointChange),
		error: Schema.Union([
			SessionNotFoundError,
			CheckpointNotFoundError,
			RequiresGitError,
			WorkspaceArchivedError,
			GitTimeoutError,
			DaemonInternalError,
		]),
	}),
	// Puts the workspace's files back as they were just before the message was sent. Returns what it undid.
	Rpc.make("revertToMessage", {
		payload: { sessionId: Schema.String, messageId: Schema.String },
		success: Schema.Array(CheckpointChange),
		error: Schema.Union([
			SessionNotFoundError,
			CheckpointNotFoundError,
			RequiresGitError,
			WorkspaceAgentsBusyError,
			WorkspaceArchivedError,
			GitTimeoutError,
			DaemonInternalError,
		]),
	}),
	// Starts the agent if it is not running, since only a running agent knows its commands.
	Rpc.make("listSessionCommands", {
		payload: { sessionId: Schema.String },
		success: Schema.Array(AgentCommand),
		error: Schema.Union([SessionNotFoundError, AgentUnavailableError, WorkspaceArchivedError, DaemonInternalError]),
	}),
	Rpc.make("getAttachment", {
		payload: { sessionId: Schema.String, attachmentId: Schema.String },
		success: ImageData,
		error: Schema.Union([SessionNotFoundError, AttachmentNotFoundError, DaemonInternalError]),
	}),
	Rpc.make("respondToApproval", {
		payload: { sessionId: Schema.String, requestId: Schema.String, decision: ApprovalDecision },
		error: Schema.Union([SessionNotFoundError, ApprovalNotFoundError, DaemonInternalError]),
	}),
	// Approving switches the chat to the chosen mode. Codex then gets "Implement the plan." as the next message,
	// while Claude carries on in the same turn.
	Rpc.make("respondToPlan", {
		payload: { sessionId: Schema.String, requestId: Schema.String, answer: PlanAnswer },
		error: Schema.Union([
			SessionNotFoundError,
			PlanNotFoundError,
			ProviderChangeError,
			ModeNotAllowedError,
			SessionBusyError,
			AgentUnavailableError,
			ImagesNotSupportedError,
			WorkspaceArchivedError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("answerQuestion", {
		payload: { sessionId: Schema.String, requestId: Schema.String, answers: QuestionAnswers },
		error: Schema.Union([SessionNotFoundError, QuestionNotFoundError, DaemonInternalError]),
	}),
	// Stops the running turn and keeps the agent process. Queued messages are dropped and come back with their
	// images, oldest first, for the composer to restore.
	Rpc.make("interruptSession", {
		payload: { sessionId: Schema.String },
		success: Schema.Array(Schema.Struct({ text: Schema.String, images: Schema.Array(ImageData) })),
		error: Schema.Union([SessionNotFoundError, DaemonInternalError]),
	}),
	// Ends the agent process. The next message resumes through the native session id.
	Rpc.make("stopSession", {
		payload: { sessionId: Schema.String },
		error: Schema.Union([SessionNotFoundError, DaemonInternalError]),
	}),
	Rpc.make("searchConversations", {
		payload: { query: Schema.String.check(Schema.isMaxLength(160)) },
		success: Schema.Array(Schema.Struct({ sessionId: Schema.String, sequence: Schema.Int, excerpt: Schema.String })),
		error: DaemonInternalError,
	}),
	// Up to limit stored events before beforeSequence, oldest first. null reads the latest page. A chat opens on
	// that page, subscribes after its last event, and loads older pages as the user scrolls up.
	Rpc.make("loadSessionHistory", {
		payload: {
			sessionId: Schema.String,
			beforeSequence: Schema.NullOr(Schema.Int),
			limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
		},
		success: Schema.Array(SessionEvent),
		error: Schema.Union([SessionNotFoundError, DaemonInternalError]),
	}),
	// Stored events after afterSequence, then live events. -1 starts from the beginning.
	Rpc.make("subscribeSession", {
		payload: { sessionId: Schema.String, afterSequence: Schema.Int },
		success: SessionEvent,
		error: Schema.Union([SessionNotFoundError, ResubscribeRequiredError, DaemonInternalError]),
		stream: true,
	}),
	// Every session of the active workspaces as it is now, then every change (status, title, native id) across
	// all workspaces. The snapshot is read after the watch starts, so a change can come twice: keep the newest
	// updatedAt.
	Rpc.make("watchSessions", {
		success: AgentSession,
		error: DaemonInternalError,
		stream: true,
	}),
) {}
