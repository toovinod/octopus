import { type AgentCapabilities, AgentKind } from "@repo/contracts/AgentSession";
import { AgentEvent, type ApprovalOutcome } from "@repo/contracts/AgentEvent";
import { Deferred, Effect, FiberHandle, Option, Ref, Schema } from "effect";
import { makeAgentSession, type TurnDriver } from "../makeAgentSession.ts";
import type { AgentAdapter } from "../AgentAdapter.ts";

export const Recording = Schema.Struct({
	kind: AgentKind,
	nativeSessionId: Schema.String,
	turns: Schema.Array(Schema.Array(AgentEvent)),
});
export type Recording = typeof Recording.Type;

// Lets a test hold a recorded event back and decide how a steer ends. Without it a recording takes no steer.
export interface ReplayControl {
	beforeEvent(event: AgentEvent): Effect.Effect<void>;
	readonly steerTurn: TurnDriver["steerTurn"];
}

const replayCapabilities: AgentCapabilities = {
	resume: true,
	interrupt: true,
	fileChangeApprovals: true,
	mcpApprovals: true,
	steerWhileRunning: false,
	modes: ["ask", "plan", "fullAccess"],
};

// Approval requests pause playback until they are answered. The session core emits
// session.started and approval.resolved itself, so recorded copies of those are skipped.
export const makeReplayAdapter = (recording: Recording, control?: ReplayControl): AgentAdapter => ({
	kind: recording.kind,
	capabilities: { ...replayCapabilities, steerWhileRunning: control !== undefined },
	authModes: ["apiKey", "subscription"],
	checkAuth: () => Effect.succeed({ status: "loggedIn", account: null }),
	listModels: () =>
		Effect.succeed({
			models: [
				{
					id: "replay",
					label: "Replay",
					description: "",
					efforts: ["low", "high"],
					defaultEffort: "low",
					contextWindow: null,
					supportsImages: true,
				},
			],
			defaultModel: "replay",
		}),
	startSession: Effect.fn("ReplayAdapter.startSession")(function* () {
		const session = yield* makeAgentSession({ ...replayCapabilities, steerWhileRunning: control !== undefined });
		const nextTurn = yield* Ref.make(0);
		const playback = yield* FiberHandle.make();

		const play = (event: AgentEvent) =>
			Effect.gen(function* () {
				if (control) yield* control.beforeEvent(event);
				if (event.type === "approval.requested") {
					const answered = yield* Deferred.make<ApprovalOutcome>();
					const { type: _, ...request } = event;
					yield* session.requestApproval(request, (outcome) => Deferred.succeed(answered, outcome));
					// A cancelled approval means the turn is being interrupted, so playback stops.
					if ((yield* Deferred.await(answered)) === "cancelled") {
						return yield* Effect.interrupt;
					}
				} else if (event.type === "question.asked") {
					// Plays questions the way Claude asks them: inside the turn, which goes on once they are answered.
					const answered = yield* Deferred.make<void>();
					const { type: _, ...request } = event;
					yield* session.askQuestions(request, () => Deferred.succeed(answered, undefined));
					yield* Deferred.await(answered);
				} else if (event.type === "plan.proposed") {
					// Plays a plan the way Codex offers one: after the turn, waiting for the next message.
					const { type: _, ...request } = event;
					yield* session.proposePlan(request, (outcome) =>
						Effect.succeed(
							outcome.type === "approve"
								? Option.some("Implement the plan.")
								: outcome.type === "revise" && outcome.feedback.trim() !== ""
									? Option.some(outcome.feedback)
									: Option.none(),
						),
					);
				} else if (
					event.type !== "session.started" &&
					event.type !== "approval.resolved" &&
					event.type !== "plan.resolved" &&
					event.type !== "question.resolved"
				) {
					yield* session.emit(event);
				}
			});

		yield* session.setNativeSessionId(recording.nativeSessionId);
		return yield* session.start({
			// One command, so the composer's command list can be tried without a real agent.
			listCommands: Effect.succeed([{ name: "/review", description: "Review the changes", argumentHint: null }]),
			startTurn: () =>
				Effect.gen(function* () {
					const index = yield* Ref.getAndUpdate(nextTurn, (n) => n + 1);
					const turn = recording.turns[index];
					if (turn === undefined) {
						return yield* session.emit({
							type: "turn.completed",
							turnId: `replay-${index}`,
							result: {
								status: "failed",
								message: "The recording has no more turns.",
							},
						});
					}
					yield* FiberHandle.run(playback, Effect.forEach(turn, play, { discard: true }));
				}),
			steerTurn: control?.steerTurn ?? (() => Effect.succeed(true)),
			updateSettings: () => Effect.void,
			interruptTurn: Effect.gen(function* () {
				yield* FiberHandle.clear(playback);
				const index = (yield* Ref.get(nextTurn)) - 1;
				yield* session.emit({
					type: "turn.completed",
					turnId: `replay-${index}`,
					result: { status: "interrupted" },
				});
			}),
		});
	}),
});
