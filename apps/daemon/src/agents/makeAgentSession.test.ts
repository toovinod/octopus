import {
	type AgentSession,
	makeAgentSession,
	MAX_QUEUED_MESSAGES,
	TurnWatchdogSettings,
	unsentNotice,
} from "./makeAgentSession.ts";
import { AgentProcessError, AgentProtocolError, type AgentSessionHandle, type UserMessage } from "./AgentAdapter.ts";
import type { AgentEvent, QuestionOutcome, PlanOutcome } from "@repo/contracts/AgentEvent";
import { Deferred, Duration, Effect, Option, Stream } from "effect";
import { userMessage } from "../testing/userMessage.ts";
import { describe, expect, test } from "bun:test";

const capabilities = {
	resume: false,
	interrupt: true,
	fileChangeApprovals: false,
	mcpApprovals: false,
	steerWhileRunning: false,
	modes: ["ask"],
} as const;

const watchdog = { idleTimeout: Duration.millis(200), interruptGrace: Duration.millis(200) };

// A driver for an agent that starts every turn and then goes quiet. How it answers an interrupt is up to the test.
const runQuietAgent = <A>(
	onInterrupt: (session: AgentSession) => Effect.Effect<void>,
	program: (handle: AgentSessionHandle, session: AgentSession) => Effect.Effect<A, unknown>,
) =>
	Effect.gen(function* () {
		const session = yield* makeAgentSession(capabilities);
		const handle = yield* session.start({
			startTurn: () => Effect.void,
			steerTurn: () => Effect.succeed(true),
			interruptTurn: onInterrupt(session),
			updateSettings: () => Effect.void,
			listCommands: Effect.succeed([]),
		});
		return yield* program(handle, session);
	}).pipe(Effect.scoped, Effect.provideService(TurnWatchdogSettings, watchdog), Effect.runPromise);

const turnResults = (handle: AgentSessionHandle) =>
	handle.events.pipe(
		Stream.takeUntil((event) => event.type === "turn.completed"),
		Stream.runCollect,
		Effect.map((events) =>
			events.filter(
				(event): event is Extract<AgentEvent, { type: "turn.completed" }> => event.type === "turn.completed",
			),
		),
	);

const stalledMessage =
	"The agent sent nothing for 200ms, so Octopus stopped the turn. Send your message again to retry.";

describe("makeAgentSession turn watchdog", () => {
	test("stops a turn that sends nothing and fails it with a clear error", async () => {
		let interrupts = 0;
		const results = await runQuietAgent(
			(session) =>
				Effect.gen(function* () {
					interrupts++;
					yield* session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } });
				}),
			(handle) => handle.sendMessage(userMessage("hi")).pipe(Effect.andThen(turnResults(handle))),
		);
		expect(interrupts).toBe(1);
		expect(results).toEqual([
			{ type: "turn.completed", turnId: "turn-1", result: { status: "failed", message: stalledMessage } },
		]);
	});

	test("ends the turn itself when the agent ignores the interrupt, then ends the session", async () => {
		const events = await runQuietAgent(
			() => Effect.void,
			// Collects until the session ends, so a late end of the stopped turn can never complete a later one.
			(handle) => handle.sendMessage(userMessage("hi")).pipe(Effect.andThen(Stream.runCollect(handle.events))),
		);
		expect(events.at(-1)).toEqual({
			type: "turn.completed",
			turnId: expect.stringMatching(/^octopus-/),
			result: { status: "failed", message: stalledMessage },
		});
	});

	test("each turn that fails to start gets its own id, so one notice never replaces another", async () => {
		const results = await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const handle: AgentSessionHandle = yield* session.start({
				startTurn: () => Effect.fail(new AgentProtocolError({ message: "rejected", cause: null })),
				steerTurn: () => Effect.succeed(true),
				interruptTurn: Effect.void,
				updateSettings: () => Effect.void,
				listCommands: Effect.succeed([]),
			});
			yield* handle.sendMessage(userMessage("one"));
			yield* handle.sendMessage(userMessage("two"));
			return yield* handle.events.pipe(
				Stream.filter((event) => event.type === "turn.completed"),
				Stream.take(2),
				Stream.runCollect,
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		const ids = results.map((event) => (event.type === "turn.completed" ? event.turnId : ""));
		expect(new Set(ids).size).toBe(2);
	});

	test("keeps a turn that is still sending events, or waiting on the user", async () => {
		const results = await runQuietAgent(
			() => Effect.die("the watchdog should not interrupt"),
			(handle, session) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("hi"));
					for (let index = 0; index < 4; index++) {
						yield* Effect.sleep("100 millis");
						yield* session.emit({ type: "message.delta", itemId: "msg-1", text: "." });
					}
					yield* session.requestApproval(
						{
							requestId: "approval-1",
							itemId: "cmd-1",
							kind: "command",
							summary: "bun test",
							reason: null,
							choices: ["allowOnce", "deny"],
						},
						() => Effect.void,
					);
					yield* Effect.sleep("500 millis");
					yield* handle.respondToApproval("approval-1", "allowOnce");
					yield* session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } });
					return yield* turnResults(handle);
				}),
		);
		expect(results).toEqual([{ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } }]);
	});

	test("agent activity it does not show still keeps the turn alive", async () => {
		const results = await runQuietAgent(
			() => Effect.die("the watchdog should not interrupt"),
			(handle, session) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("hi"));
					for (let index = 0; index < 4; index++) {
						yield* Effect.sleep("100 millis");
						yield* session.touch;
					}
					yield* session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } });
					return yield* turnResults(handle);
				}),
		);
		expect(results).toEqual([{ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } }]);
	});
});

test("a message sent after the session ended fails instead of being lost", async () => {
	const error = await runQuietAgent(
		() => Effect.void,
		(handle, session) => session.end.pipe(Effect.andThen(Effect.flip(handle.sendMessage(userMessage("late"))))),
	);
	expect(error._tag).toBe("AgentProcessError");
});

test("runs a queued message's beforeTurn only once the turn ahead of it has ended", async () => {
	const steps: Array<string> = [];
	await Effect.gen(function* () {
		const session = yield* makeAgentSession(capabilities);
		const handle: AgentSessionHandle = yield* session.start({
			startTurn: (message) => Effect.sync(() => void steps.push(`start ${message.text}`)),
			steerTurn: () => Effect.succeed(true),
			interruptTurn: Effect.void,
			updateSettings: () => Effect.void,
			listCommands: Effect.succeed([]),
		});
		const beforeTurn = (text: string) => Effect.sync(() => void steps.push(`before ${text}`));
		yield* handle.sendMessage(userMessage("one"), { beforeTurn: beforeTurn("one") });
		yield* handle.sendMessage(userMessage("two"), { beforeTurn: beforeTurn("two") });
		yield* Effect.sleep("50 millis");
		steps.push("end one");
		yield* session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } });
		yield* Effect.sleep("50 millis");
	}).pipe(Effect.scoped, Effect.runPromise);
	expect(steps).toEqual(["before one", "start one", "end one", "before two", "start two"]);
});

test("a stop drops the queued messages and hands them back", async () => {
	const [dropped, started] = await Effect.gen(function* () {
		const started: Array<string> = [];
		const session = yield* makeAgentSession(capabilities);
		const handle: AgentSessionHandle = yield* session.start({
			startTurn: (message) => Effect.sync(() => void started.push(message.text)),
			steerTurn: () => Effect.succeed(true),
			interruptTurn: session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } }),
			updateSettings: () => Effect.void,
			listCommands: Effect.succeed([]),
		});
		yield* handle.sendMessage(userMessage("one"));
		yield* handle.sendMessage(userMessage("two"));
		yield* handle.sendMessage(userMessage("three"));
		yield* Effect.sleep("20 millis");
		const dropped = yield* handle.dropQueued;
		yield* handle.interrupt;
		yield* Effect.sleep("50 millis");
		return [dropped.map(({ text }) => text), started] as const;
	}).pipe(Effect.scoped, Effect.runPromise);
	expect(dropped).toEqual(["two", "three"]);
	expect(started).toEqual(["one"]);
});

describe("makeAgentSession queued messages", () => {
	// An agent that starts every turn and then goes quiet, and ends its turn when interrupted.
	const quietDriver = (session: AgentSession, started: Array<string>) => ({
		startTurn: (message: UserMessage) => Effect.sync(() => void started.push(message.text)),
		steerTurn: () => Effect.succeed(true),
		interruptTurn: session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } }),
		updateSettings: () => Effect.void,
		listCommands: Effect.succeed([]),
	});

	test("edit, steer and delete target distinct queued IDs even with identical text", async () => {
		await Effect.gen(function* () {
			const session = yield* makeAgentSession({ ...capabilities, steerWhileRunning: true });
			const started: string[] = [];
			const steered: string[] = [];
			const ready = yield* Deferred.make<void>();
			const handle = yield* session.start({
				...quietDriver(session, started),
				startTurn: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
				steerTurn: (message) =>
					Effect.sync(() => {
						steered.push(message.text);
						return true;
					}),
			});
			yield* handle.sendMessage(userMessage("start"), {});
			yield* Deferred.await(ready);
			for (const id of ["a", "b", "c"]) yield* handle.sendMessage({ ...userMessage("same"), id }, {});
			expect(yield* handle.changeQueuedMessage("b", { kind: "edit", text: "edited" })).toBe("edited");
			expect(yield* handle.changeQueuedMessage("b", { kind: "steer" })).toBe("steered");
			expect(yield* handle.changeQueuedMessage("b", { kind: "steer" })).toBe("missing");
			expect(yield* handle.changeQueuedMessage("a", { kind: "delete" })).toBe("deleted");
			expect(steered).toEqual(["edited"]);
			expect((yield* handle.dropQueued).map((m) => m.id)).toEqual(["c"]);
		}).pipe(Effect.scoped, Effect.runPromise);
	});

	test("branch history reaches the driver without duplicating text in the transcript", async () => {
		await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const started: string[] = [];
			const handle = yield* session.start(quietDriver(session, started));
			yield* handle.sendMessage({ ...userMessage("alternative"), priorConversation: "earlier answer" }, {});
			const message = yield* handle.events.pipe(
				Stream.filter((event) => event.type === "user.message"),
				Stream.runHead,
				Effect.timeout("2 seconds"),
			);
			expect(Option.getOrThrow(message)).toMatchObject({ text: "alternative" });
			yield* Effect.sleep("20 millis");
			expect(started[0]).toContain("earlier answer");
			expect(started[0]).toEndWith("alternative");
		}).pipe(Effect.scoped, Effect.runPromise);
	});
	test("the earlier conversation goes with the first message that reaches the agent, and only that one", async () => {
		await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const started: string[] = [];
			const handle = yield* session.start({
				...quietDriver(session, started),
				startTurn: (message) =>
					Effect.suspend(() => {
						started.push(message.text);
						return Effect.asVoid(
							session.emit({ type: "turn.completed", turnId: message.id, result: { status: "completed" } }),
						);
					}),
			});
			const send = (text: string, options = {}) =>
				handle.sendMessage({ ...userMessage(text), priorConversation: "earlier answer" }, options);
			const preparing = yield* Deferred.make<void>();
			const hold = {
				beforeTurn: Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.sleep("20 millis"))),
			};
			yield* send("cancelled", hold);
			yield* Deferred.await(preparing);
			expect(yield* handle.dropQueued).toHaveLength(1);
			yield* send("refused", {
				authorize: Effect.fail(new AgentProcessError({ message: "Provider disabled", cause: null })),
			});
			yield* send("taken");
			yield* send("next");
			yield* handle.events.pipe(
				Stream.filter((event) => event.type === "user.message"),
				Stream.take(3),
				Stream.runDrain,
				Effect.timeout("2 seconds"),
			);
			yield* Effect.sleep("20 millis");
			expect(started).toHaveLength(2);
			expect(started[0]).toContain("earlier answer");
			expect(started[0]).toEndWith("taken");
			expect(started[1]).toBe("next");
		}).pipe(Effect.scoped, Effect.runPromise);
	});
	const discardInto = (discarded: Array<string>, text: string) => ({
		discard: Effect.sync(() => void discarded.push(text)),
	});

	const storedMessages = (events: ReadonlyArray<AgentEvent>) =>
		events.flatMap((event) => (event.type === "user.message" ? [event.text] : []));

	test("a queued message is stored only once its turn starts, so one a stop drops leaves no trace", async () => {
		const discarded: Array<string> = [];
		const events = await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const handle: AgentSessionHandle = yield* session.start(quietDriver(session, []));
			yield* handle.sendMessage(userMessage("one"), discardInto(discarded, "one"));
			yield* handle.sendMessage(userMessage("two"), discardInto(discarded, "two"));
			yield* Effect.sleep("20 millis");
			yield* handle.dropQueued;
			yield* handle.interrupt;
			return yield* handle.events.pipe(
				Stream.takeUntil((event) => event.type === "turn.completed"),
				Stream.runCollect,
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(storedMessages(events)).toEqual(["one"]);
		expect(discarded).toEqual(["two"]);
	});

	test("a stop while the agent is still taking a turn reaches the turn once the agent has it", async () => {
		const calls: Array<string> = [];
		const result = await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const taking = yield* Deferred.make<void>();
			const release = yield* Deferred.make<void>();
			const handle: AgentSessionHandle = yield* session.start({
				startTurn: () =>
					Effect.gen(function* () {
						calls.push("start");
						yield* Deferred.succeed(taking, undefined);
						yield* Deferred.await(release);
						calls.push("started");
					}),
				steerTurn: () => Effect.succeed(true),
				interruptTurn: Effect.sync(() => void calls.push("interrupt")).pipe(
					Effect.andThen(session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } })),
				),
				updateSettings: () => Effect.void,
				listCommands: Effect.succeed([]),
			});
			yield* handle.sendMessage(userMessage("hi"));
			yield* Deferred.await(taking);
			yield* handle.interrupt;
			yield* Deferred.succeed(release, undefined);
			return yield* turnResults(handle);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(calls).toEqual(["start", "started", "interrupt"]);
		expect(result).toEqual([{ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } }]);
	});

	test("a stop while a queued message's beforeTurn runs drops it instead of starting it", async () => {
		const started: Array<string> = [];
		const dropped = await Effect.gen(function* () {
			const session = yield* makeAgentSession(capabilities);
			const handle: AgentSessionHandle = yield* session.start(quietDriver(session, started));
			const gate = yield* Deferred.make<void>();
			yield* handle.sendMessage(userMessage("one"));
			yield* handle.sendMessage(userMessage("two"), { beforeTurn: Deferred.await(gate) });
			yield* Effect.sleep("20 millis");
			yield* session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } });
			yield* Effect.sleep("20 millis");
			const dropped = yield* handle.dropQueued;
			yield* handle.interrupt;
			yield* Deferred.succeed(gate, undefined);
			yield* Effect.sleep("50 millis");
			return dropped.map(({ text }) => text);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(dropped).toEqual(["two"]);
		expect(started).toEqual(["one"]);
	});

	test("the watchdog giving up on a turn says which queued messages were not sent", async () => {
		const discarded: Array<string> = [];
		const events = await runQuietAgent(
			() => Effect.void,
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("one"));
					yield* handle.sendMessage(userMessage("two"), discardInto(discarded, "two"));
					return yield* Stream.runCollect(handle.events);
				}),
		);
		expect(storedMessages(events)).toEqual(["one"]);
		expect(events).toContainEqual(unsentNotice([userMessage("two")]));
		expect(events.at(-1)?.type).toBe("turn.completed");
		expect(discarded).toEqual(["two"]);
	});

	test("a session that ends with queued messages says which were not sent", async () => {
		const discarded: Array<string> = [];
		const events = await runQuietAgent(
			() => Effect.void,
			(handle, session) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("one"));
					yield* handle.sendMessage(userMessage("two"), discardInto(discarded, "two"));
					yield* handle.sendMessage(userMessage("three"), discardInto(discarded, "three"));
					yield* Effect.sleep("20 millis");
					yield* session.end;
					return yield* Stream.runCollect(handle.events);
				}),
		);
		expect(storedMessages(events)).toEqual(["one"]);
		expect(events.at(-1)).toEqual(unsentNotice([userMessage("two"), userMessage("three")]));
		expect(discarded).toEqual(["two", "three"]);
	});
});

describe("makeAgentSession plans", () => {
	const plan = { requestId: "plan-1", itemId: "plan-1", text: "1. Add tests", choices: ["auto", "ask"] } as const;

	const proposed = (session: AgentSession, answers: Array<PlanOutcome>) =>
		session.proposePlan(plan, (outcome) =>
			Effect.sync(() => {
				answers.push(outcome);
				return outcome.type === "approve" ? Option.some("Implement the plan.") : Option.none();
			}),
		);

	const planEvents = (handle: AgentSessionHandle, count: number) =>
		handle.events.pipe(
			Stream.filter((event) => event.type === "plan.proposed" || event.type === "plan.resolved"),
			Stream.take(count),
			Stream.runCollect,
		);

	test("answers a plan once, returns the agent's next message, and refuses a mode it did not offer", async () => {
		const answers: Array<PlanOutcome> = [];
		const result = await runQuietAgent(
			() => Effect.void,
			(handle, session) =>
				Effect.gen(function* () {
					yield* proposed(session, answers);
					const refused = yield* handle
						.respondToPlan("plan-1", { type: "approve", mode: "fullAccess" })
						.pipe(Effect.flip);
					const next = yield* handle.respondToPlan("plan-1", { type: "approve", mode: "auto" });
					const again = yield* handle.respondToPlan("plan-1", { type: "approve", mode: "auto" }).pipe(Effect.flip);
					return { refused: refused._tag, next, again: again._tag, events: yield* planEvents(handle, 2) };
				}),
		);
		expect(result.refused).toBe("ApprovalChoiceError");
		expect(result.next).toEqual(Option.some("Implement the plan."));
		expect(result.again).toBe("PlanNotFoundError");
		expect(answers).toEqual([{ type: "approve", mode: "auto" }]);
		expect(result.events.map((event) => event.type)).toEqual(["plan.proposed", "plan.resolved"]);
	});

	test("a message the full queue refuses leaves a waiting plan alone", async () => {
		const answers: Array<PlanOutcome> = [];
		const refused = await runQuietAgent(
			() => Effect.void,
			(handle, session) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("start"));
					yield* Effect.sleep("20 millis");
					for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) yield* handle.sendMessage(userMessage(`queued ${i}`));
					yield* proposed(session, answers);
					return yield* handle.sendMessage(userMessage("one too many")).pipe(Effect.flip);
				}),
		);
		expect(refused._tag).toBe("SessionBusyError");
		expect(answers).toEqual([]);
	});

	test("a new message or a stop cancels a waiting plan", async () => {
		const answers: Array<PlanOutcome> = [];
		const events = await runQuietAgent(
			(session) => session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } }),
			(handle, session) =>
				Effect.gen(function* () {
					yield* proposed(session, answers);
					yield* handle.sendMessage(userMessage("actually, use a queue"));
					yield* proposed(session, answers);
					yield* handle.interrupt;
					return yield* planEvents(handle, 4);
				}),
		);
		expect(answers).toEqual([{ type: "cancelled" }, { type: "cancelled" }]);
		expect(events.filter((event) => event.type === "plan.resolved")).toEqual([
			{ type: "plan.resolved", requestId: "plan-1", outcome: { type: "cancelled" } },
			{ type: "plan.resolved", requestId: "plan-1", outcome: { type: "cancelled" } },
		]);
	});
});

describe("makeAgentSession questions", () => {
	const request = {
		requestId: "q-1",
		itemId: "q-1",
		questions: [
			{ id: "db", header: "DB", question: "Which?", options: [], multiSelect: false, allowsOther: true, secret: false },
			{ id: "key", header: "Key", question: "Key?", options: [], multiSelect: false, allowsOther: true, secret: true },
		],
	};

	const questionEvents = (handle: AgentSessionHandle, count: number) =>
		handle.events.pipe(
			Stream.filter((event) => event.type === "question.asked" || event.type === "question.resolved"),
			Stream.take(count),
			Stream.runCollect,
		);

	test("passes every answer to the agent once, and stores none for a secret question", async () => {
		const outcomes: Array<QuestionOutcome> = [];
		const result = await runQuietAgent(
			() => Effect.void,
			(handle, session) =>
				Effect.gen(function* () {
					yield* session.askQuestions(request, (outcome) => Effect.sync(() => void outcomes.push(outcome)));
					yield* handle.answerQuestion("q-1", { db: ["SQLite"], key: ["s3cret"] });
					const again = yield* handle.answerQuestion("q-1", { db: ["SQLite"] }).pipe(Effect.flip);
					return { again: again._tag, events: yield* questionEvents(handle, 2) };
				}),
		);
		expect(outcomes).toEqual([{ type: "answered", answers: { db: ["SQLite"], key: ["s3cret"] } }]);
		expect(result.again).toBe("QuestionNotFoundError");
		expect(result.events.at(-1)).toEqual({
			type: "question.resolved",
			requestId: "q-1",
			outcome: { type: "answered", answers: { db: ["SQLite"] } },
		});
	});

	test("a new message or a stop cancels waiting questions", async () => {
		const outcomes: Array<QuestionOutcome> = [];
		await runQuietAgent(
			(session) => session.emit({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } }),
			(handle, session) =>
				Effect.gen(function* () {
					const ask = session.askQuestions(request, (outcome) => Effect.sync(() => void outcomes.push(outcome)));
					yield* ask;
					yield* handle.sendMessage(userMessage("never mind"));
					yield* ask;
					yield* handle.interrupt;
					return yield* questionEvents(handle, 4);
				}),
		);
		expect(outcomes).toEqual([{ type: "cancelled" }, { type: "cancelled" }]);
	});
});

describe("makeAgentSession native id", () => {
	test("reports each new native id, as after /clear, so a restart resumes the latest conversation", async () => {
		const [events, id] = await runQuietAgent(
			() => Effect.void,
			(handle, session) =>
				Effect.gen(function* () {
					yield* session.setNativeSessionId("native-1");
					yield* session.setNativeSessionId("native-1");
					yield* session.setNativeSessionId("native-2");
					return [yield* handle.events.pipe(Stream.take(2), Stream.runCollect), yield* handle.nativeSessionId] as const;
				}),
		);
		expect(events).toEqual([
			{ type: "session.started", nativeSessionId: "native-1" },
			{ type: "session.started", nativeSessionId: "native-2" },
		]);
		expect(id).toBe("native-2");
	});
});
