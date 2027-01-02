import { RegistryError, ProviderRpcs } from "@repo/contracts/ProviderRegistry";
import { SessionService } from "../sessions/SessionService.ts";
import { SessionRpcs } from "@repo/contracts/SessionRpcs";
import { UsageLimits } from "../sessions/UsageLimits.ts";
import { orInternalError } from "./orInternalError.ts";
import { Effect, Redacted, Stream } from "effect";

export const SessionRpcHandlers = SessionRpcs.merge(ProviderRpcs).toLayer(
	Effect.gen(function* () {
		const sessions = yield* SessionService;
		const limits = yield* UsageLimits;
		return SessionRpcs.merge(ProviderRpcs).of({
			providerCli: sessions.providerCli,
			addProviderProfile: sessions.registry.add,
			providerRegistry: sessions.registry.list,
			changeProvider: sessions.registry.configure,
			providerCapabilities: (input) =>
				Effect.gen(function* () {
					const registry = yield* sessions.registry.list(input);
					const agents = yield* sessions.profileAgents(registry).pipe(
						Effect.tapError((cause) => Effect.logWarning("Could not load provider capabilities", cause)),
						Effect.mapError(() => new RegistryError({ code: "Storage" })),
					);
					if ((yield* sessions.registry.list(input)).revision !== registry.revision)
						return yield* new RegistryError({ code: "RevisionConflict" });
					return { registry, agents };
				}).pipe(
					// Checking an account can itself record a new sign-in, so read once more before calling it a conflict.
					Effect.retry({ times: 1, while: (error) => error.code === "RevisionConflict" }),
				),
			listAgents: () => sessions.listAgents.pipe(orInternalError("list agents")),
			setAgentApiKey: ({ agent, apiKey }) =>
				sessions.setApiKey(agent, apiKey).pipe(orInternalError("save the API key")),
			removeAgentApiKey: ({ agent }) => sessions.removeApiKey(agent).pipe(orInternalError("remove the API key")),
			createSession: (input) => sessions.create(input).pipe(orInternalError("create the chat")),
			forkSession: ({ sessionId, beforeMessageId }) =>
				sessions.fork(sessionId, beforeMessageId).pipe(orInternalError("copy the thread")),
			listActiveSessions: () => sessions.activeSessions.pipe(orInternalError("load active chats")),
			listSessions: ({ workspaceId }) => sessions.list(workspaceId).pipe(orInternalError("list chats")),
			renameSession: ({ sessionId, title }) =>
				sessions.rename(sessionId, title).pipe(orInternalError("rename the chat")),
			changeQueuedMessage: ({ sessionId, messageId, change }) =>
				sessions.changeQueuedMessage(sessionId, messageId, change).pipe(orInternalError("change queued message")),
			sendMessage: ({ sessionId, text, images, steer }) =>
				sessions.sendMessage(sessionId, text, images, steer).pipe(orInternalError("send the message")),
			continueSession: ({ sessionId }) =>
				sessions.continueAfterLimit(sessionId).pipe(orInternalError("continue the chat")),
			setContinueAtReset: ({ sessionId, enabled }) =>
				sessions.setContinueAtReset(sessionId, enabled).pipe(orInternalError("change when the chat continues")),
			getContinueAfterLimits: () => limits.continueByDefault.pipe(orInternalError("read the usage limit setting")),
			setContinueAfterLimits: ({ enabled }) =>
				limits.setContinueByDefault(enabled).pipe(orInternalError("save the usage limit setting")),
			previewRevert: ({ sessionId, messageId }) =>
				sessions.previewRevert(sessionId, messageId).pipe(orInternalError("read the checkpoint")),
			revertToMessage: ({ sessionId, messageId }) =>
				sessions.revertToMessage(sessionId, messageId).pipe(orInternalError("revert the files")),
			listSessionCommands: ({ sessionId }) =>
				sessions.listCommands(sessionId).pipe(orInternalError("list the commands")),
			respondToApproval: ({ sessionId, requestId, decision }) =>
				sessions.respondToApproval(sessionId, requestId, decision).pipe(orInternalError("answer the approval")),
			respondToPlan: ({ sessionId, requestId, answer }) =>
				sessions.respondToPlan(sessionId, requestId, answer).pipe(orInternalError("answer the plan")),
			answerQuestion: ({ sessionId, requestId, answers }) =>
				sessions.answerQuestion(sessionId, requestId, answers).pipe(orInternalError("answer the questions")),
			interruptSession: ({ sessionId }) => sessions.interrupt(sessionId).pipe(orInternalError("stop the turn")),
			stopSession: ({ sessionId }) => sessions.stop(sessionId).pipe(orInternalError("stop the agent")),
			searchConversations: ({ query }) =>
				sessions.searchConversations(query).pipe(orInternalError("search conversations")),
			loadSessionHistory: ({ sessionId, beforeSequence, limit }) =>
				sessions.history(sessionId, beforeSequence, limit).pipe(orInternalError("load the chat")),
			subscribeSession: ({ sessionId, afterSequence }) =>
				sessions
					.subscribe(sessionId, afterSequence)
					.pipe(
						Stream.catchTag("LocalDatabaseError", (error) =>
							Stream.fromEffect(Effect.fail(error).pipe(orInternalError("load the chat"))),
						),
					),
			watchSessions: () =>
				sessions.watch.pipe(
					Stream.catchTag("LocalDatabaseError", (error) =>
						Stream.fromEffect(Effect.fail(error).pipe(orInternalError("list chats"))),
					),
				),
			setAgentAuthMode: ({ agent, mode }) =>
				sessions.setAuthMode(agent, mode).pipe(orInternalError("save the sign-in choice")),
			startAgentLogin: ({ agent, providerInstanceId, method }) =>
				sessions.startLogin(agent, providerInstanceId, method).pipe(orInternalError("start the sign-in")),
			signOutAgent: ({ agent, providerInstanceId, stopRunning }) =>
				sessions.signOut(agent, providerInstanceId, stopRunning).pipe(orInternalError("sign out")),
			submitAgentLoginCode: ({ agent, code, providerInstanceId }) =>
				sessions
					.submitLoginCode(agent, Redacted.value(code), providerInstanceId)
					.pipe(orInternalError("finish the sign-in")),
			watchAgentLogins: () => sessions.watchLogins,
			updateSessionSettings: ({ sessionId, model, effort, mode, agent, expectedAgent, providerInstanceId }) =>
				sessions
					.updateSettings(sessionId, { model, effort, mode }, agent, expectedAgent, providerInstanceId)
					.pipe(orInternalError("change the model")),
			getAttachment: ({ sessionId, attachmentId }) =>
				sessions.getAttachment(sessionId, attachmentId).pipe(orInternalError("load the image")),
		});
	}),
);
