import {
	Clock,
	DateTime,
	Deferred,
	Duration,
	Effect,
	Fiber,
	FileSystem,
	Layer,
	Logger,
	Metric,
	Option,
	Queue,
	Redacted,
	Schedule,
	Schema,
	type Scope,
	Stream,
	Tracer,
} from "effect";
import {
	type AgentAdapter,
	type AgentAuth,
	AgentAuthError,
	AgentNotInstalledError,
	AgentProtocolError,
	type StartSessionInput,
} from "../agents/AgentAdapter.ts";
import {
	agentSession,
	sessionAttachment,
	sessionEvent,
	task,
	taskRun,
	workspace as workspaceTable,
} from "../database/schema.ts";
import {
	commandWithApproval,
	TEST_CLAUDE_LOGIN_URL,
	TEST_LOGIN_URL,
	testAgentServices,
} from "../testing/testAgentServices.ts";
import { runInTempDir, runServiceTest, type Services, withServices } from "../testing/runServiceTest.ts";
import { type AgentSession, makeAgentSession, unsentNotice } from "../agents/makeAgentSession.ts";
import type { AgentSessionStatus, AgentKind, AgentMode } from "@repo/contracts/AgentSession";
import { ClaudeAdapter, ClaudeAdapterConfig } from "../agents/claude/ClaudeAdapter.ts";
import { makeReplayAdapter, type Recording } from "../agents/replay/ReplayAdapter.ts";
import { CredentialStore, CredentialStoreError } from "../agents/CredentialStore.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { CodexAdapter, CodexAdapterConfig } from "../agents/codex/CodexAdapter.ts";
import { DATABASE_FILE_NAME, LocalDatabase } from "../database/LocalDatabase.ts";
import { SessionService, STREAMED_TEXT_MAX_LENGTH } from "./SessionService.ts";
import { memoryCredentialStore } from "../testing/memoryCredentialStore.ts";
import { testProcessRegistry } from "../testing/testProcessRegistry.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { saveDatabaseImage } from "../testing/saveDatabaseImage.ts";
import { testDaemonConfig } from "../testing/testDaemonConfig.ts";
import type { SessionEvent } from "@repo/contracts/SessionEvent";
import { ProjectService } from "../projects/ProjectService.ts";
import { ClaudeQuery } from "../agents/claude/ClaudeQuery.ts";
import { AgentProbeSettings } from "./AgentProbeSettings.ts";
import { orInternalError } from "../rpc/orInternalError.ts";
import { AgentEvent } from "@repo/contracts/AgentEvent";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { UsageLimits } from "./UsageLimits.ts";
import { isDeepStrictEqual } from "node:util";
import { asc, eq, sql } from "drizzle-orm";
import { TestClock } from "effect/testing";
import { runGit } from "../git/runGit.ts";
import { join } from "node:path";

const addWorkspace = Effect.fn("addWorkspace")(function* (tempDir: string) {
	const path = yield* makeTestRepository(join(tempDir, "repo"));
	const project = yield* Effect.flatMap(ProjectService, (projects) => projects.add(path));
	return yield* Effect.flatMap(WorkspaceService, (workspaces) =>
		workspaces.create({ kind: "inPlace", projectId: project.id }),
	);
});

const addSession = Effect.fn("addSession")(function* (tempDir: string, agent: AgentKind = "codex") {
	const workspace = yield* addWorkspace(tempDir);
	const sessions = yield* SessionService;
	return yield* sessions.create({ workspaceId: workspace.id, agent, model: "replay", effort: null });
});

const statusOf = (sessionId: string) =>
	Effect.flatMap(LocalDatabase, (database) =>
		database.query((db) => db.select().from(agentSession).where(eq(agentSession.id, sessionId))),
	).pipe(Effect.map(([row]) => row?.status));

const waitForStatus = (sessionId: string, status: AgentSessionStatus) =>
	statusOf(sessionId).pipe(
		Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: (current) => current === status }),
		Effect.timeout("5 seconds"),
	);

const eventsUntil = (sessionId: string, afterSequence: number, type: AgentEvent["type"]) =>
	Effect.flatMap(SessionService, (sessions) =>
		sessions.subscribe(sessionId, afterSequence).pipe(
			Stream.takeUntil((stored) => stored.event.type === type),
			Stream.runCollect,
		),
	).pipe(Effect.timeout("5 seconds"));

const storedEvents = (sessionId: string) =>
	Effect.flatMap(LocalDatabase, (database) =>
		database.query((db) =>
			db.select().from(sessionEvent).where(eq(sessionEvent.sessionId, sessionId)).orderBy(asc(sessionEvent.sequence)),
		),
	);

// A fresh session is already idle, so a finished turn is detected by its stored events instead.
const waitForStored = (sessionId: string, count: number) =>
	storedEvents(sessionId).pipe(
		Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: (rows) => rows.length >= count }),
		Effect.timeout("10 seconds"),
	);

// Records every startSession input, so tests can check what the service passed to the agent.
const spyOn = (adapter: AgentAdapter) => {
	const inputs: Array<StartSessionInput> = [];
	const spy: AgentAdapter = {
		...adapter,
		startSession: (input) => {
			inputs.push(input);
			return adapter.startSession(input);
		},
	};
	return { inputs, spy };
};

const messages = (turnId: string, count: number): Array<AgentEvent> => [
	...Array.from(
		{ length: count },
		(_, index): AgentEvent => ({
			type: "message.completed",
			itemId: `${turnId}-${index}`,
			text: "ok",
		}),
	),
	{ type: "turn.completed", turnId, result: { status: "completed" } },
];

const runWithRecording = <A, E>(recording: Recording, program: (tempDir: string) => Effect.Effect<A, E, Services>) =>
	runInTempDir((tempDir) =>
		withServices(
			join(tempDir, "data"),
			testAgentServices({
				claude: makeReplayAdapter({ ...recording, kind: "claude" }),
				codex: makeReplayAdapter(recording),
			}),
		)(program(tempDir)),
	);

// A Codex agent whose turn streams these deltas, then does what `then` says, as a model that pauses or dies
// mid-reply. Interrupting the turn ends it, as a real agent does.
const streamingAgent = (
	deltas: ReadonlyArray<AgentEvent>,
	then: (session: AgentSession) => Effect.Effect<void>,
): AgentAdapter => {
	const replay = makeReplayAdapter(commandWithApproval);
	return {
		...replay,
		startSession: () =>
			Effect.gen(function* () {
				const session = yield* makeAgentSession(replay.capabilities);
				yield* session.setNativeSessionId("thread-streaming");
				return yield* session.start({
					startTurn: () => Effect.forEach(deltas, session.emit, { discard: true }).pipe(Effect.andThen(then(session))),
					steerTurn: () => Effect.succeed(true),
					interruptTurn: session.emit({ type: "turn.completed", turnId: "t1", result: { status: "interrupted" } }),
					updateSettings: () => Effect.void,
					listCommands: Effect.succeed([]),
				});
			}),
	};
};

const runWithCodex = <A, E>(codex: AgentAdapter, program: (tempDir: string) => Effect.Effect<A, E, Services>) =>
	runInTempDir((tempDir) =>
		withServices(
			join(tempDir, "data"),
			testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
		)(program(tempDir)),
	);

// What a subscriber that has every stored event gets within a moment: only the text streamed so far.
const snapshotAfterStored = (sessionId: string) =>
	Effect.gen(function* () {
		const sessions = yield* SessionService;
		const stored = yield* storedEvents(sessionId);
		return yield* sessions
			.subscribe(sessionId, stored.at(-1)?.sequence ?? -1)
			.pipe(Stream.interruptWhen(Effect.sleep("200 millis")), Stream.runCollect);
	});

const sequences = (events: ReadonlyArray<SessionEvent>) => events.map((stored) => stored.sequence);

// Tests that label sessions by model must advertise those models at the adapter boundary.
const replayModels = (...ids: string[]): AgentAdapter => {
	const adapter = makeReplayAdapter(commandWithApproval);
	return {
		...adapter,
		listModels: (auth) =>
			adapter.listModels(auth).pipe(
				Effect.map((catalog) => ({
					...catalog,
					models: catalog.models.flatMap((model) => [model, ...ids.map((id) => ({ ...model, id }))]),
				})),
			),
	};
};
describe("SessionService", () => {
	test("folder project keeps its chat when initialized", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const projects = yield* ProjectService;
				const workspaces = yield* WorkspaceService;
				const path = join(tempDir, "notes");
				yield* fs.makeDirectory(path);
				const project = yield* projects.add(path, false, true);
				const { id } = yield* workspaces.create({ kind: "inPlace", projectId: project.id });

				const sessions = yield* SessionService;
				const session = yield* sessions.create({ workspaceId: id, agent: "codex", model: "replay", effort: null });
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.respondToApproval(session.id, "0", "allowOnce");
				yield* waitForStatus(session.id, "idle");
				const events = yield* storedEvents(session.id);
				expect(events.some((row) => row.type === "turn.completed")).toBe(true);
				expect((yield* Effect.flip(sessions.previewRevert(session.id, "missing")))._tag).toBe("RequiresGitError");
				expect((yield* Effect.flip(sessions.revertToMessage(session.id, "missing")))._tag).toBe("RequiresGitError");
				expect(yield* fs.exists(join(path, ".git"))).toBe(false);
				expect(yield* projects.add(path, true)).toMatchObject({ id: project.id, kind: "git", defaultBranch: "main" });
				expect(yield* workspaces.get(id)).toMatchObject({ branch: "main", baseBranch: "main" });
				expect(yield* storedEvents(session.id)).toEqual(events);
			}),
		);
	});
	test("creates idle sessions of both agents in one workspace", async () => {
		const sessions = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const workspace = yield* addWorkspace(tempDir);
				const service = yield* SessionService;
				yield* service.create({ workspaceId: workspace.id, agent: "claude", model: "claude-opus-5-5", effort: null });
				yield* service.create({ workspaceId: workspace.id, agent: "codex", model: "gpt-first", effort: null });
				yield* service.create({ workspaceId: workspace.id, agent: "codex", model: "gpt-first", effort: null });
				return yield* service.list(workspace.id);
			}),
		);
		expect(sessions.map((session) => [session.agent, session.status, session.authMode])).toEqual([
			["claude", "idle", "subscription"],
			["codex", "idle", "subscription"],
			["codex", "idle", "subscription"],
		]);
	});

	test("starts the agent to list its commands before the first message", async () => {
		const commands = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				return yield* sessions.listCommands(session.id);
			}),
		);
		expect(commands).toEqual([{ name: "/review", description: "Review the changes", argumentHint: null }]);
	});

	test("stores events with gapless sequences and keeps deltas live only", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const live = yield* eventsUntil(session.id, -1, "turn.completed").pipe(Effect.forkChild);
				// Let the subscription register before the turn starts.
				yield* Effect.sleep("100 millis");
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.respondToApproval(session.id, "0", "allowOnce");
				const received = yield* Fiber.join(live);
				yield* waitForStatus(session.id, "idle");
				const [row] = yield* sessions.list(session.workspaceId);
				return { received, stored: yield* storedEvents(session.id), row };
			}),
		);
		expect(result.received.map((stored) => [stored.event.type, stored.sequence])).toEqual([
			["session.started", 0],
			["user.message", 1],
			["message.delta", null],
			["message.delta", null],
			["message.completed", 2],
			["tool.started", 3],
			["approval.requested", 4],
			["approval.resolved", 5],
			["tool.completed", 6],
			["turn.completed", 7],
		]);
		expect(result.stored.map((row) => row.sequence)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(result.stored.some((row) => row.type === "message.delta")).toBe(false);
		expect(result.row?.nativeSessionId).toBe("thread-replay");
	});

	test("publishes reasoning deltas live and stores only the completed reasoning", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "thread-thinking",
			turns: [
				[
					{ type: "reasoning.delta", itemId: "r1", text: "Plan" },
					{ type: "reasoning.delta", itemId: "r1", text: " it" },
					{ type: "reasoning.completed", itemId: "r1", text: "Plan it" },
					{ type: "turn.completed", turnId: "t1", result: { status: "completed" } },
				],
			],
		};
		const result = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const live = yield* eventsUntil(session.id, -1, "turn.completed").pipe(Effect.forkChild);
				// Let the subscription register before the turn starts.
				yield* Effect.sleep("100 millis");
				yield* sessions.sendMessage(session.id, "think", [], false);
				const received = yield* Fiber.join(live);
				yield* waitForStatus(session.id, "idle");
				return { received, stored: yield* storedEvents(session.id) };
			}),
		);
		expect(result.received.map((stored) => [stored.event.type, stored.sequence])).toEqual([
			["session.started", 0],
			["user.message", 1],
			["reasoning.delta", null],
			["reasoning.delta", null],
			["reasoning.completed", 2],
			["turn.completed", 3],
		]);
		expect(result.stored.map((row) => row.type)).toEqual([
			"session.started",
			"user.message",
			"reasoning.completed",
			"turn.completed",
		]);
	});

	test("a subscriber that joins mid-reply first gets the text streamed so far", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const more = Effect.runSync(Deferred.make<void>());
		// A turn that streams part of a reply, then waits, as a model does between tokens.
		const codex: AgentAdapter = {
			...replay,
			startSession: () =>
				Effect.gen(function* () {
					const session = yield* makeAgentSession(replay.capabilities);
					yield* session.setNativeSessionId("thread-partial");
					return yield* session.start({
						startTurn: () =>
							Effect.gen(function* () {
								const streamed: Array<AgentEvent> = [
									{ type: "message.delta", itemId: "m0", text: "Done" },
									{ type: "message.completed", itemId: "m0", text: "Done" },
									{ type: "reasoning.delta", itemId: "r1", text: "Thi" },
									{ type: "reasoning.delta", itemId: "r1", text: "nk" },
									{ type: "message.delta", itemId: "m1", text: "Hel" },
									{ type: "message.delta", itemId: "m1", text: "lo" },
								];
								yield* Effect.forEach(streamed, session.emit, { discard: true });
								yield* Deferred.await(more);
								yield* session.emit({ type: "message.delta", itemId: "m1", text: "!" });
							}),
						steerTurn: () => Effect.succeed(true),
						interruptTurn: Effect.void,
						updateSettings: () => Effect.void,
						listCommands: Effect.succeed([]),
					});
				}),
		};
		const received = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					yield* sessions.sendMessage(session.id, "go", [], false);
					yield* waitForStored(session.id, 3);
					// Let the deltas after the stored reply reach the service.
					yield* Effect.sleep("100 millis");
					const subscriber = yield* sessions
						.subscribe(session.id, -1)
						.pipe(Stream.take(6), Stream.runCollect, Effect.timeout("5 seconds"), Effect.forkChild);
					yield* Effect.sleep("100 millis");
					yield* Deferred.succeed(more, undefined);
					return yield* Fiber.join(subscriber);
				}),
			),
		);
		expect(received.map((stored) => [stored.event.type, stored.sequence])).toEqual([
			["session.started", 0],
			["user.message", 1],
			["message.completed", 2],
			["reasoning.delta", null],
			["message.delta", null],
			["message.delta", null],
		]);
		expect(received.slice(3).map((stored) => stored.event)).toEqual([
			{ type: "reasoning.delta", itemId: "r1", text: "Think", snapshot: true },
			{ type: "message.delta", itemId: "m1", text: "Hello", snapshot: true },
			{ type: "message.delta", itemId: "m1", text: "!" },
		]);
	});

	test("keeps only the latest streamed text of a long reply, marked as cut", async () => {
		const long = "a".repeat(STREAMED_TEXT_MAX_LENGTH);
		const codex = streamingAgent(
			[
				{ type: "message.delta", itemId: "m1", text: `start${long}` },
				{ type: "message.delta", itemId: "m1", text: "end" },
			],
			() => Effect.void,
		);
		const received = await runWithCodex(codex, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "go", [], false);
				yield* waitForStored(session.id, 2);
				yield* Effect.sleep("100 millis");
				return yield* snapshotAfterStored(session.id);
			}),
		);
		expect(received.map((stored) => stored.event)).toEqual([
			{ type: "message.delta", itemId: "m1", text: `…${long.slice(3)}end`, snapshot: true },
		]);
	});

	test("an interrupted turn leaves no streamed text behind", async () => {
		const codex = streamingAgent([{ type: "message.delta", itemId: "m1", text: "Hel" }], () => Effect.void);
		const received = await runWithCodex(codex, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "go", [], false);
				yield* waitForStored(session.id, 2);
				yield* Effect.sleep("100 millis");
				yield* sessions.interrupt(session.id);
				yield* waitForStored(session.id, 3);
				return yield* snapshotAfterStored(session.id);
			}),
		);
		expect(received).toEqual([]);
	});

	test("an agent that dies mid-reply leaves no streamed text behind", async () => {
		const codex = streamingAgent([{ type: "message.delta", itemId: "m1", text: "Hel" }], (session) =>
			Effect.sleep("50 millis").pipe(
				Effect.andThen(session.fail(new AgentProtocolError({ message: "Codex exited.", cause: null }))),
			),
		);
		const received = await runWithCodex(codex, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "go", [], false);
				yield* waitForStatus(session.id, "failed");
				return yield* snapshotAfterStored(session.id);
			}),
		);
		expect(received).toEqual([]);
	});

	test("a cursor subscription has no gap or duplicate while events arrive during paging", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "thread-many",
			turns: [messages("first", 450), messages("second", 450)],
		};
		const received = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "first", [], false);
				yield* waitForStored(session.id, 453);
				yield* sessions.sendMessage(session.id, "second", [], false);
				return yield* sessions.subscribe(session.id, 10).pipe(
					Stream.takeUntil((stored) => stored.event.type === "turn.completed" && stored.event.turnId === "second"),
					Stream.runCollect,
				);
			}),
		);
		// 1 session.started, then the user message and 451 agent events per turn, starting after the cursor at 10.
		expect(sequences(received)).toEqual(Array.from({ length: 1 + 452 * 2 - 11 }, (_, index) => index + 11));
	});

	test("approving a plan switches the mode and sends the agent's implement message, and refuses full access when untrusted", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "thread-plan",
			turns: [
				[
					{ type: "message.completed", itemId: "msg-1", text: "Here is the plan." },
					{ type: "turn.completed", turnId: "plan", result: { status: "completed" } },
					{
						type: "plan.proposed",
						requestId: "plan-1",
						itemId: "plan-1",
						text: "1. Add tests",
						choices: ["ask", "fullAccess"],
					},
				],
				messages("build", 1),
			],
		};
		const result = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.updateSettings(session.id, { model: "replay", effort: null, mode: "plan" });
				yield* sessions.sendMessage(session.id, "plan the work", [], false);
				// A waiting plan needs the user, like an approval.
				yield* waitForStatus(session.id, "awaitingApproval");
				const refused = yield* sessions
					.respondToPlan(session.id, "plan-1", { type: "approve", mode: "fullAccess" })
					.pipe(Effect.flip);
				yield* sessions.respondToPlan(session.id, "plan-1", { type: "approve", mode: "ask" });
				yield* waitForStored(session.id, 9);
				yield* waitForStatus(session.id, "idle");
				const [row] = yield* sessions.list(session.workspaceId);
				return { refused, mode: row?.mode, stored: yield* storedEvents(session.id) };
			}),
		);
		expect(result.refused).toMatchObject({ _tag: "ModeNotAllowedError", reason: "untrustedProject" });
		expect(result.mode).toBe("ask");
		expect(result.stored.map((row) => row.type)).toEqual([
			"session.started",
			"user.message",
			"message.completed",
			"turn.completed",
			"plan.proposed",
			"plan.resolved",
			"user.message",
			"message.completed",
			"turn.completed",
		]);
		const implement = result.stored.at(-3)?.payload;
		expect(implement).toMatchObject({ type: "user.message", text: "Implement the plan." });
	});

	test("waits on the user while questions are open, and the turn goes on once they are answered", async () => {
		const recording: Recording = {
			kind: "claude",
			nativeSessionId: "claude-questions",
			turns: [
				[
					{
						type: "question.asked",
						requestId: "q-1",
						itemId: "q-1",
						questions: [
							{
								id: "q0",
								header: "DB",
								question: "Which database?",
								options: [{ label: "SQLite", description: "" }],
								multiSelect: false,
								allowsOther: true,
								secret: false,
							},
						],
					},
					{ type: "message.completed", itemId: "msg-1", text: "Using SQLite." },
					{ type: "turn.completed", turnId: "t1", result: { status: "completed" } },
				],
			],
		};
		const stored = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "ask me", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.answerQuestion(session.id, "q-1", { q0: ["SQLite"] });
				yield* waitForStored(session.id, 6);
				yield* waitForStatus(session.id, "idle");
				return yield* storedEvents(session.id);
			}),
		);
		expect(stored.map((row) => row.type)).toEqual([
			"session.started",
			"user.message",
			"question.asked",
			"question.resolved",
			"message.completed",
			"turn.completed",
		]);
	});

	test("fork copies only preceding text, starts independently and rejects unknown cuts", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "original",
			turns: [messages("one", 1), messages("two", 1)],
		};
		await runWithRecording(recording, (dir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const source = yield* addSession(dir);
				yield* sessions.sendMessage(source.id, "first", [], false);
				yield* waitForStored(source.id, 4);
				yield* sessions.sendMessage(source.id, "second", [], false);
				yield* waitForStored(source.id, 7);
				const history = yield* sessions.history(source.id, null, 20);
				const cut = history[4]?.event;
				if (cut?.type !== "user.message") throw new Error("missing prompt");
				const branch = yield* sessions.fork(source.id, cut.itemId);
				expect(branch.nativeSessionId).toBeNull();
				const copied = yield* sessions.history(branch.id, null, 20);
				expect(sequences(copied)).toEqual([0, 1]);
				expect(copied.map((row) => row.event.type)).toEqual(["user.message", "message.completed"]);
				const first = copied[0]?.event;
				if (first?.type !== "user.message") throw new Error("missing prior context");
				expect(first.itemId.startsWith("copy:")).toBe(true);
				const duplicate = yield* sessions.fork(source.id, null);
				expect(yield* sessions.history(duplicate.id, null, 20)).toHaveLength(4);
				expect(yield* Effect.isFailure(sessions.fork(source.id, "bad"))).toBe(true);
				expect(yield* sessions.list(source.workspaceId)).toHaveLength(3);
				yield* sessions.sendMessage(branch.id, "alternative", [], false);
				yield* waitForStored(branch.id, 6);
				expect(yield* sessions.history(source.id, null, 20)).toEqual(history);
			}),
		);
	});
	test("pages stored history backwards, and a subscription after the latest page joins it", async () => {
		// session.started, the user message and 8 agent events: sequences 0 to 9.
		const recording: Recording = { kind: "codex", nativeSessionId: "thread-pages", turns: [messages("first", 7)] };
		const result = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const empty = yield* sessions.history(session.id, null, 4);
				yield* sessions.sendMessage(session.id, "first", [], false);
				yield* waitForStored(session.id, 10);
				expect((yield* sessions.list(session.workspaceId)).find((row) => row.id === session.id)?.title).toBe("first");
				expect(yield* sessions.searchConversations("FIRST")).toEqual([
					{ sessionId: session.id, sequence: 1, excerpt: "first" },
				]);
				expect((yield* sessions.searchConversations("ok")).length).toBe(7);
				expect(yield* sessions.searchConversations("%%")).toEqual([]);
				expect(yield* sessions.searchConversations("thread-pages")).toEqual([]);
				const latest = yield* sessions.history(session.id, null, 4);
				const before = yield* sessions.history(session.id, 6, 4);
				const oldest = yield* sessions.history(session.id, 2, 4);
				const exact = yield* sessions.history(session.id, 10, 10);
				const first = yield* sessions.history(session.id, 0, 4);
				const missing = yield* Effect.flip(sessions.history("nope", null, 4));
				yield* sessions.sendMessage(session.id, "second", [], false);
				const joined = yield* sessions.subscribe(session.id, latest.at(-1)?.sequence ?? -1).pipe(
					Stream.takeUntil((stored) => stored.event.type === "turn.completed"),
					Stream.runCollect,
					Effect.timeout("5 seconds"),
				);
				return { empty, latest, before, oldest, exact, first, missing, joined };
			}),
		);
		expect(result.empty).toEqual([]);
		expect(sequences(result.latest)).toEqual([6, 7, 8, 9]);
		expect(sequences(result.before)).toEqual([2, 3, 4, 5]);
		expect(sequences(result.oldest)).toEqual([0, 1]);
		expect(sequences(result.exact)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(result.first).toEqual([]);
		expect(result.missing._tag).toBe("SessionNotFoundError");
		// The second message has no recorded turn, so it fails at once: its user message, then turn.completed.
		expect(sequences(result.joined)).toEqual([10, 11]);
	});

	test("a failed turn leaves the session failed, and the next message still runs", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "thread-failed",
			turns: [
				[{ type: "turn.completed", turnId: "broken", result: { status: "failed", message: "Rate limited" } }],
				messages("retry", 1),
			],
		};
		const statuses = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "first", [], false);
				yield* waitForStatus(session.id, "failed");
				const afterFailure = yield* statusOf(session.id);
				yield* sessions.sendMessage(session.id, "again", [], false);
				yield* waitForStored(session.id, 6);
				yield* waitForStatus(session.id, "idle");
				return [afterFailure, yield* statusOf(session.id)];
			}),
		);
		expect(statuses).toEqual(["failed", "idle"]);
	});

	test("a usage limit pauses the chat with its reset, and a completed turn clears it", async () => {
		const resetsAt = "2099-01-01T00:00:00.000Z";
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "limited",
			turns: [
				[{ type: "turn.completed", turnId: "1", result: { status: "failed", message: "Limit", limit: { resetsAt } } }],
				messages("2", 1),
			],
		};
		await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const session = yield* addSession(tempDir);
				const sessions = yield* SessionService;
				const pause = Effect.map(sessions.list(session.workspaceId), ([row]) => row?.limitPause);
				yield* sessions.sendMessage(session.id, "go", [], false);
				yield* waitForStatus(session.id, "failed");
				expect(yield* pause).toMatchObject({ resetsAt, continueAtReset: false, state: "waiting", continued: 0 });
				yield* sessions.sendMessage(session.id, "again", [], false);
				yield* waitForStatus(session.id, "idle");
				expect(yield* pause).toBeNull();
			}),
		);
	});

	describe("continuing after a usage limit", () => {
		// Ends its first turns with a limit that resets an hour later, and every turn after them as completed.
		const limitedAgent = (kind: AgentKind, limits: number): AgentAdapter => {
			const replay = makeReplayAdapter({ ...commandWithApproval, kind });
			let turns = 0;
			return {
				...replay,
				startSession: () =>
					Effect.gen(function* () {
						const session = yield* makeAgentSession(replay.capabilities);
						yield* session.setNativeSessionId(`thread-${kind}`);
						return yield* session.start({
							startTurn: () =>
								Effect.gen(function* () {
									const now = yield* Clock.currentTimeMillis;
									const resetsAt = DateTime.formatIso(DateTime.makeUnsafe(now + Duration.toMillis("1 hour")));
									const limited = { status: "failed", message: "Limit", limit: { resetsAt } } as const;
									const result = ++turns <= limits ? limited : ({ status: "completed" } as const);
									yield* session.emit({ type: "turn.completed", turnId: `t${turns}`, result });
								}),
							steerTurn: () => Effect.succeed(true),
							interruptTurn: Effect.void,
							updateSettings: () => Effect.void,
							listCommands: Effect.succeed([]),
						});
					}),
			};
		};

		// Each start is one run of the daemon on the same data. Only the test moves the clock, and just past a reset:
		// git runs for real meanwhile, and a longer jump would pass its time limit.
		const runLimited = <A, E>(
			limits: number,
			program: (
				start: ReturnType<typeof withServices>,
				tempDir: string,
			) => Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>,
		) => {
			const agents = { claude: limitedAgent("claude", limits), codex: limitedAgent("codex", limits) };
			return runInTempDir((tempDir) =>
				program(withServices(join(tempDir, "data"), testAgentServices(agents)), tempDir).pipe(
					Effect.provide(TestClock.layer()),
				),
			);
		};

		const until = (sessionId: string, status: AgentSessionStatus) =>
			TestClock.withLive(waitForStatus(sessionId, status));
		const pauseOf = (sessionId: string) =>
			Effect.flatMap(LocalDatabase, (database) =>
				database.query((db) => db.select().from(agentSession).where(eq(agentSession.id, sessionId))),
			).pipe(Effect.map(([row]) => row?.limitPause));
		const sent = (sessionId: string) =>
			Effect.map(storedEvents(sessionId), (rows) => rows.filter((row) => row.type === "user.message").length);
		// A chat that hit the limit and continues at the reset.
		const pausedSession = Effect.fn("pausedSession")(function* (workspaceId: string, agent: AgentKind = "codex") {
			const sessions = yield* SessionService;
			const session = yield* sessions.create({ workspaceId, agent, model: "replay", effort: null });
			yield* sessions.sendMessage(session.id, "go", [], false);
			yield* until(session.id, "failed");
			yield* sessions.setContinueAtReset(session.id, true);
			return session.id;
		});

		test("continues once at the reset, also when Continue now races the timer", () =>
			runLimited(1, (start, tempDir) =>
				start(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const id = yield* pausedSession((yield* addWorkspace(tempDir)).id);
						yield* TestClock.adjust("59 minutes");
						expect(yield* sent(id)).toBe(1);
						yield* Effect.all([Effect.exit(sessions.continueAfterLimit(id)), TestClock.adjust("100 seconds")], {
							concurrency: 2,
						});
						yield* until(id, "idle");
						yield* TestClock.adjust("10 minutes");
						expect(yield* sent(id)).toBe(2);
						expect(yield* pauseOf(id)).toBeNull();
						expect((yield* Effect.flip(sessions.continueAfterLimit(id)))._tag).toBe("SessionNotPausedError");
					}),
				),
			));

		test("does not continue once turned off or stopped, or after its account changed", () =>
			runLimited(2, (start, tempDir) =>
				start(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspaceId = (yield* addWorkspace(tempDir)).id;
						const changed = yield* pausedSession(workspaceId, "codex");
						const off = yield* pausedSession(workspaceId, "claude");
						yield* sessions.setContinueAtReset(off, false);
						const stopped = yield* pausedSession(workspaceId, "claude");
						yield* sessions.stop(stopped);
						yield* sessions.registry.rotate("codex", "subscription");
						yield* TestClock.adjust("61 minutes");
						// The chat of the changed account gives up, which also shows the reset was handled.
						yield* TestClock.withLive(
							pauseOf(changed).pipe(
								Effect.repeat({
									schedule: Schedule.spaced("10 millis"),
									until: (pause) => pause?.continueAtReset === false,
								}),
								Effect.timeout("5 seconds"),
							),
						);
						expect(yield* Effect.forEach([changed, off, stopped], sent)).toEqual([1, 1, 1]);
						expect(yield* pauseOf(off)).toMatchObject({ state: "waiting", continued: 0 });
						expect(yield* pauseOf(stopped)).toMatchObject({ state: "waiting", continueAtReset: false });
					}),
				),
			));

		// The user signs in elsewhere while the chat waits for its reset.
		const withSignIn = <A, E>(
			program: (
				signIn: (status: { readonly account: string | null; readonly payPerUse?: boolean }) => void,
				tempDir: string,
			) => Effect.Effect<A, E, Services>,
		) => {
			let status: { readonly account: string | null; readonly payPerUse?: boolean } = { account: "first@example.com" };
			const codex: AgentAdapter = {
				...limitedAgent("codex", 1),
				checkAuth: () => Effect.sync(() => ({ status: "loggedIn", ...status })),
			};
			return runInTempDir((tempDir) =>
				withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: limitedAgent("claude", 0), codex }),
				)(
					program((next) => {
						status = next;
					}, tempDir),
				).pipe(Effect.provide(TestClock.layer())),
			);
		};

		test.each([
			["another account", { account: "second@example.com" }],
			["a Console account without a name", { account: null, payPerUse: true }],
		])(
			"does not continue by itself on %s signed in to outside Octopus",
			(_case, next) =>
				withSignIn((signIn, tempDir) =>
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const id = yield* pausedSession((yield* addWorkspace(tempDir)).id);
						yield* sessions.stop(id);
						yield* sessions.setContinueAtReset(id, true);
						signIn(next);
						// The first try finds the other account, and the next one gives up.
						yield* TestClock.adjust("20 minutes").pipe(
							Effect.andThen(TestClock.withLive(Effect.sleep("50 millis"))),
							Effect.andThen(pauseOf(id)),
							Effect.repeat({ until: (pause) => pause?.continueAtReset === false, times: 60 }),
						);
						expect(yield* pauseOf(id)).toMatchObject({ continueAtReset: false });
						expect(yield* sent(id)).toBe(1);
						yield* sessions.sendMessage(id, "go on", [], false);
						yield* until(id, "idle");
						expect(yield* sent(id)).toBe(2);
					}),
				),
			20_000,
		);

		test("a chat that starts while its account is signed out does not run", () => {
			let checks = 0;
			let signOut: Effect.Effect<void> = Effect.void;
			const codex: AgentAdapter = {
				...limitedAgent("codex", 0),
				// The sign-out finishes after the first check has read the account.
				checkAuth: () =>
					++checks === 1
						? signOut.pipe(Effect.as({ status: "loggedIn", account: "first@example.com" }))
						: Effect.succeed({ status: "loggedOut" }),
			};
			return runInTempDir((tempDir) =>
				withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: limitedAgent("claude", 0), codex }),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspaceId = (yield* addWorkspace(tempDir)).id;
						const { id } = yield* sessions.create({ workspaceId, agent: "codex", model: "replay", effort: null });
						signOut = sessions.registry.rotate("codex", "subscription").pipe(Effect.orDie, Effect.asVoid);
						expect(yield* Effect.flip(sessions.sendMessage(id, "go", [], false))).toMatchObject({
							availability: { status: "loggedOut" },
						});
						expect(yield* sent(id)).toBe(0);
					}),
				),
			);
		});

		test("only the user moves a chat onto an account that pays per use", () =>
			withSignIn((signIn, tempDir) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const id = yield* pausedSession((yield* addWorkspace(tempDir)).id);
					signIn({ account: "paid@example.com", payPerUse: true });
					yield* sessions.registry.rotate("codex", "subscription");
					expect(yield* Effect.flip(sessions.sendMessage(id, "a result", [], false, "agent"))).toMatchObject({
						availability: { message: "The sign-in changed. Send a message to continue with it." },
					});
					expect(yield* sent(id)).toBe(1);
					// Looking at the commands moves the chat, but it must not then continue by itself on the new account.
					yield* sessions.stop(id);
					yield* sessions.setContinueAtReset(id, true);
					yield* sessions.listCommands(id);
					expect(yield* pauseOf(id)).toMatchObject({ continueAtReset: false });
					yield* sessions.sendMessage(id, "go on", [], false);
					yield* until(id, "idle");
					expect(yield* sent(id)).toBe(2);
				}),
			));

		for (const closed of [false, true]) {
			test(`a restart continues the chat once, with the reset ${closed ? "before" : "after"} it`, () =>
				runLimited(1, (start, tempDir) =>
					Effect.gen(function* () {
						const id = yield* start(Effect.flatMap(addWorkspace(tempDir), (workspace) => pausedSession(workspace.id)));
						if (closed) {
							// As if the daemon died after storing the turn's end and before the chat's status.
							yield* start(
								Effect.flatMap(LocalDatabase, (database) =>
									database.query((db) =>
										db.update(agentSession).set({ status: "running" }).where(eq(agentSession.id, id)),
									),
								),
							);
							yield* TestClock.adjust("2 hours");
						}
						yield* start(
							Effect.gen(function* () {
								if (!closed) yield* TestClock.adjust("61 minutes");
								yield* until(id, "idle");
								yield* TestClock.adjust("10 minutes");
								expect(yield* sent(id)).toBe(2);
							}),
						);
					}),
				));
		}

		test("a closed usage window survives a restart and other windows, until its account reports it open", () =>
			runInTempDir((tempDir) =>
				Effect.gen(function* () {
					const run = <A, E>(program: Effect.Effect<A, E, UsageLimits>) =>
						Effect.provide(
							program,
							UsageLimits.layer.pipe(
								Layer.provide(LocalDatabase.layer),
								Layer.provide([testDaemonConfig(tempDir), BunServices.layer]),
							),
						);
					const resetsAt = "2099-01-01T00:00:00.000Z";
					const weekly = { window: "1 week", status: "rejected", usedPercent: 100, resetsAt } as const;
					yield* run(Effect.flatMap(UsageLimits, (limits) => limits.record("a@0", weekly)));
					yield* run(
						Effect.gen(function* () {
							const limits = yield* UsageLimits;
							yield* limits.record("a@0", { ...weekly, window: "5 hours", status: "allowed" });
							expect(yield* limits.blockedUntil("a@0", "claude-opus-5-6")).toBe(resetsAt);
							yield* limits.record("a@0", { ...weekly, status: "allowed" });
							// A window of one model holds only that model.
							const own = { ...weekly, window: "7 days (with extra usage)" };
							yield* limits.record("a@0", { ...own, model: "claude-opus-5-6" });
							yield* limits.record("a@0", { ...own, model: "claude-sonnet-5-6", status: "allowed" });
						}),
					);
					const blocked = (model: string) =>
						run(Effect.flatMap(UsageLimits, (limits) => limits.blockedUntil("a@0", model)));
					expect(yield* blocked("claude-opus-5-6")).toBe(resetsAt);
					expect(yield* blocked("claude-sonnet-5-6")).toBeNull();
				}),
			));

		test("waits for the user after continuing three times without a completed turn", () =>
			runLimited(4, (start, tempDir) =>
				start(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const id = yield* pausedSession((yield* addWorkspace(tempDir)).id);
						for (const continued of [1, 2, 3]) {
							yield* TestClock.adjust("61 minutes");
							yield* TestClock.withLive(
								Effect.all([pauseOf(id), statusOf(id)]).pipe(
									Effect.repeat({
										schedule: Schedule.spaced("10 millis"),
										until: ([pause, status]) =>
											pause?.continued === continued && pause.state === "waiting" && status === "failed",
									}),
									Effect.timeout("5 seconds"),
								),
							);
						}
						expect(yield* pauseOf(id)).toMatchObject({ continueAtReset: false });
						yield* TestClock.adjust("5 hours");
						yield* sessions.continueAfterLimit(id);
						yield* until(id, "idle");
						expect(yield* sent(id)).toBe(5);
					}),
				),
			));

		test("a crash between the claim and the message leaves the chat uncertain until the user continues it", () =>
			runLimited(1, (start, tempDir) =>
				Effect.gen(function* () {
					const id = yield* start(
						Effect.gen(function* () {
							const id = yield* pausedSession((yield* addWorkspace(tempDir)).id);
							const database = yield* LocalDatabase;
							// What is stored when the daemon dies just before the message is.
							yield* database.query((db) =>
								db
									.update(agentSession)
									.set({
										status: "running",
										limitPause: sql`json_set(${agentSession.limitPause}, '$.state', 'continuing')`,
									})
									.where(eq(agentSession.id, id)),
							);
							return id;
						}),
					);
					yield* start(
						Effect.gen(function* () {
							const sessions = yield* SessionService;
							yield* TestClock.adjust("2 hours");
							expect(yield* pauseOf(id)).toMatchObject({ state: "uncertain", continueAtReset: true });
							yield* sessions.continueAfterLimit(id);
							yield* until(id, "idle");
							expect(yield* sent(id)).toBe(2);
						}),
					);
				}),
			));
	});

	test("a subscriber that falls behind gets ResubscribeRequiredError with its last sequence", async () => {
		const recording: Recording = {
			kind: "codex",
			nativeSessionId: "thread-burst",
			turns: [messages("warm", 1), messages("burst", 1_500)],
		};
		const result = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "warm", [], false);
				yield* waitForStored(session.id, 3);
				const firstReceived = yield* Deferred.make<void>();
				const gate = yield* Deferred.make<void>();
				const received: Array<SessionEvent> = [];
				const subscriber = yield* sessions.subscribe(session.id, -1).pipe(
					Stream.runForEach((stored) =>
						Effect.gen(function* () {
							received.push(stored);
							yield* Deferred.succeed(firstReceived, undefined);
							yield* Deferred.await(gate);
						}),
					),
					Effect.flip,
					Effect.forkChild,
				);
				// A history event has arrived, so the live subscription is already registered.
				yield* Deferred.await(firstReceived);
				yield* sessions.sendMessage(session.id, "burst", [], false);
				yield* waitForStored(session.id, 1_504);
				// Rows are stored before they are published, so give the subscriber's buffer time to fill.
				yield* Effect.sleep("200 millis");
				yield* Deferred.succeed(gate, undefined);
				const error = yield* Fiber.join(subscriber);
				return { error, received };
			}),
		);
		expect(result.error._tag).toBe("ResubscribeRequiredError");
		expect(result.received.length).toBeLessThan(1_504);
		expect(result.error._tag === "ResubscribeRequiredError" && result.error.lastSequence).toBe(
			result.received.at(-1)?.sequence ?? -1,
		);
	});

	test("counts a subscriber's buffer in UTF-8 bytes, not characters", async () => {
		// 200 messages of 2,000 three-byte characters: 0.4 million characters, but 1.2 MB, over the 1 MB budget.
		const wide = "\u6f22".repeat(2_000);
		const burst: Array<AgentEvent> = [
			...Array.from(
				{ length: 200 },
				(_, index): AgentEvent => ({
					type: "message.completed",
					itemId: `wide-${index}`,
					text: wide,
				}),
			),
			{ type: "turn.completed", turnId: "burst", result: { status: "completed" } },
		];
		const recording: Recording = { kind: "codex", nativeSessionId: "thread-wide", turns: [messages("warm", 1), burst] };
		const outcome = await runWithRecording(recording, (tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "warm", [], false);
				yield* waitForStored(session.id, 3);
				const firstReceived = yield* Deferred.make<void>();
				const gate = yield* Deferred.make<void>();
				const subscriber = yield* sessions.subscribe(session.id, -1).pipe(
					Stream.takeUntil((stored) => stored.event.type === "turn.completed" && stored.event.turnId === "burst"),
					Stream.runForEach(() =>
						Effect.gen(function* () {
							yield* Deferred.succeed(firstReceived, undefined);
							yield* Deferred.await(gate);
						}),
					),
					Effect.result,
					Effect.forkChild,
				);
				yield* Deferred.await(firstReceived);
				yield* sessions.sendMessage(session.id, "burst", [], false);
				yield* waitForStored(session.id, 205);
				yield* Effect.sleep("200 millis");
				yield* Deferred.succeed(gate, undefined);
				return yield* Fiber.join(subscriber).pipe(Effect.timeout("5 seconds"));
			}),
		);
		expect(outcome._tag === "Failure" && outcome.failure._tag).toBe("ResubscribeRequiredError");
	});

	test("runs nine sessions concurrently while each waits for approval", async () => {
		const active = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const workspace = yield* addWorkspace(tempDir);
				const created = yield* Effect.forEach(Array.from({ length: 9 }), () =>
					sessions.create({ workspaceId: workspace.id, agent: "codex", model: "replay", effort: null }),
				);
				for (const session of created) {
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
				}
				return yield* sessions.list(workspace.id);
			}),
		);
		expect(active).toHaveLength(9);
		expect(active.every((session) => session.status === "awaitingApproval")).toBe(true);
	});

	test("watching starts with every session of the active workspaces, then follows changes", async () => {
		const titles = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const workspaces = yield* WorkspaceService;
				const session = yield* addSession(tempDir);
				const workspace = yield* workspaces.get(session.workspaceId);
				const old = yield* workspaces.create({ kind: "worktree", projectId: workspace.projectId, name: "old" });
				yield* sessions.create({ workspaceId: old.id, agent: "codex", model: "replay", effort: null });
				yield* workspaces.archive(old.id, { force: false });
				// Every session above changed before the watch began, so only its first items can report them.
				const watched = yield* sessions.watch.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.timeout("5 seconds"),
					Effect.forkChild,
				);
				yield* Effect.sleep("100 millis");
				yield* sessions.rename(session.id, "Renamed");
				return (yield* Fiber.join(watched)).map((changed) => [changed.id === session.id, changed.title]);
			}),
		);
		expect(titles).toEqual([
			[true, null],
			[true, "Renamed"],
		]);
	});

	test("a watcher that reads slowly gets only each session's newest change", async () => {
		const titles = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const watched = yield* sessions.watch.pipe(
					// Busy with the snapshot while the changes pile up.
					Stream.tap(() => Effect.sleep("200 millis")),
					Stream.takeUntil((changed) => changed.title === "Title 49"),
					Stream.runCollect,
					Effect.timeout("5 seconds"),
					Effect.forkChild,
				);
				yield* Effect.sleep("50 millis");
				for (let index = 0; index < 50; index++) yield* sessions.rename(session.id, `Title ${index}`);
				return (yield* Fiber.join(watched)).map((changed) => changed.title);
			}),
		);
		expect(titles.at(-1)).toBe("Title 49");
		expect(titles.length).toBeLessThan(5);
	});

	test("a stored event that no longer decodes is skipped and the rest of the chat loads", async () => {
		const loaded = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const database = yield* LocalDatabase;
				const session = yield* addSession(tempDir);
				const payloads: Array<unknown> = [
					{ type: "user.message", itemId: "m1", text: "hi", attachments: [] },
					{ type: "message.completed", itemId: "a1" },
					{ type: "message.completed", itemId: "a2", text: "ok" },
				];
				yield* database.query((db) =>
					db.insert(sessionEvent).values(
						payloads.map((payload, sequence) => ({
							id: `event-${sequence}`,
							sessionId: session.id,
							sequence,
							type: "message.completed",
							payload,
							createdAt: "2026-01-01T00:00:00.000Z",
						})),
					),
				);
				return (yield* sessions.history(session.id, null, 10)).map((stored) => stored.sequence);
			}),
		);
		expect(loaded).toEqual([0, 2]);
	});

	test("marks sessions cut off by a restart as interrupted", async () => {
		const statuses = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const dataDir = join(tempDir, "data");
				const ids = yield* withServices(dataDir)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const database = yield* LocalDatabase;
						const workspace = yield* addWorkspace(tempDir);
						const ids = [];
						for (const status of ["running", "awaitingApproval", "idle"] as const) {
							const session = yield* sessions.create({
								workspaceId: workspace.id,
								agent: "codex",
								model: "replay",
								effort: null,
							});
							yield* database.query((db) =>
								db.update(agentSession).set({ status }).where(eq(agentSession.id, session.id)),
							);
							ids.push(session.id);
						}
						return ids;
					}),
				);
				return yield* withServices(dataDir)(Effect.forEach(ids, statusOf));
			}),
		);
		expect(statuses).toEqual(["interrupted", "interrupted", "idle"]);
	});

	test("a daemon that dies as a turn ends keeps the status its history shows", async () => {
		const result = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const live = join(tempDir, "data");
				const image = join(tempDir, "image");
				yield* fs.makeDirectory(image);
				// The turn's span ends right after its last event is stored. What the disk holds then is what a restart finds.
				class TurnSpan extends Tracer.NativeSpan {
					override end(...args: Parameters<Tracer.Span["end"]>) {
						super.end(...args);
						if (this.name === "SessionService.turn") saveDatabaseImage(live, image);
					}
				}
				const tracer = Tracer.make({ span: (options) => new TurnSpan(options) });
				const sessionId = yield* withServices(live)(
					Effect.gen(function* () {
						const session = yield* addSession(tempDir);
						const sessions = yield* SessionService;
						yield* sessions.sendMessage(session.id, "run the tests", [], false);
						yield* waitForStatus(session.id, "awaitingApproval");
						yield* sessions.respondToApproval(session.id, "0", "allowOnce");
						yield* waitForStatus(session.id, "idle");
						return session.id;
					}),
				).pipe(Effect.withTracer(tracer));
				return yield* withServices(image)(Effect.all({ status: statusOf(sessionId), stored: storedEvents(sessionId) }));
			}),
		);
		expect(result.status).toBe("idle");
		expect(result.stored.flatMap(({ type, payload }) => (type === "turn.completed" ? [payload] : []))).toMatchObject([
			{ result: { status: "completed" } },
		]);
	});

	test("a project that loses its trust stops its running agents", async () => {
		const status = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const { projectId } = yield* Effect.flatMap(WorkspaceService, (workspaces) =>
					workspaces.get(session.workspaceId),
				);
				const projects = yield* ProjectService;
				yield* projects.setTrust(projectId, true);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* projects.setTrust(projectId, false);
				return yield* waitForStatus(session.id, "interrupted");
			}),
		);
		expect(status).toBe("interrupted");
	});

	test("a restart cancels the requests it left open and ends the turn it cut off", async () => {
		const stored = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const dataDir = join(tempDir, "data");
				const sessionId = yield* withServices(dataDir)(
					Effect.gen(function* () {
						const database = yield* LocalDatabase;
						const session = yield* addSession(tempDir);
						const requests: Array<AgentEvent> = [
							{
								type: "approval.requested",
								requestId: "answered",
								itemId: "cmd-1",
								kind: "command",
								summary: "ls",
								reason: null,
								choices: ["allowOnce", "deny"],
							},
							{ type: "approval.resolved", requestId: "answered", outcome: "allowOnce" },
							{
								type: "approval.requested",
								requestId: "open",
								itemId: "cmd-2",
								kind: "command",
								summary: "rm",
								reason: null,
								choices: ["allowOnce", "deny"],
							},
						];
						yield* database.query((db) =>
							db.insert(sessionEvent).values(
								requests.map((event, sequence) => ({
									id: `event-${sequence}`,
									sessionId: session.id,
									sequence,
									type: event.type,
									payload: event,
									createdAt: "2026-01-01T00:00:00.000Z",
								})),
							),
						);
						yield* database.query((db) =>
							db.update(agentSession).set({ status: "awaitingApproval" }).where(eq(agentSession.id, session.id)),
						);
						return session.id;
					}),
				);
				return yield* withServices(dataDir)(storedEvents(sessionId));
			}),
		);
		expect(stored.slice(3).map((row) => [row.sequence, row.payload])).toEqual([
			[3, { type: "approval.resolved", requestId: "open", outcome: "cancelled" }],
			[4, { type: "turn.completed", turnId: expect.any(String), result: { status: "interrupted" } }],
		]);
	});

	test("a restart that cannot close a cut-off turn leaves it to close on the next start", async () => {
		const result = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const dataDir = join(tempDir, "data");
				// Only the database, since every other service needs the startup that keeps failing.
				const dropTrigger = LocalDatabase.use((database) =>
					database.query((db) => db.run(sql`DROP TRIGGER refuseEvents`)),
				).pipe(Effect.provide(LocalDatabase.layer.pipe(Layer.provide([testDaemonConfig(dataDir), BunServices.layer]))));
				const sessionId = yield* withServices(dataDir)(
					Effect.gen(function* () {
						const database = yield* LocalDatabase;
						const session = yield* addSession(tempDir);
						yield* database.query((db) =>
							db.update(agentSession).set({ status: "running" }).where(eq(agentSession.id, session.id)),
						);
						// The disk fills up, say, just as the restart writes the closing events.
						yield* database.query((db) =>
							db.run(
								sql`CREATE TRIGGER refuseEvents BEFORE INSERT ON sessionEvent BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
							),
						);
						return session.id;
					}),
				);
				const failedStart = yield* Effect.exit(withServices(dataDir)(Effect.void));
				yield* dropTrigger;
				return yield* withServices(dataDir)(
					Effect.all({
						failedStart: Effect.succeed(failedStart._tag),
						status: statusOf(sessionId),
						stored: storedEvents(sessionId),
					}),
				);
			}),
		);
		expect(result.failedStart).toBe("Failure");
		expect(result.status).toBe("interrupted");
		expect(result.stored.map((row) => row.payload)).toEqual([
			{ type: "turn.completed", turnId: expect.any(String), result: { status: "interrupted" } },
		]);
	});

	test("a native session id the database refuses leaves no session.started in history", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const database = yield* LocalDatabase;
				const session = yield* addSession(tempDir);
				yield* database.query((db) =>
					db.run(
						sql`CREATE TRIGGER refuseNativeId BEFORE UPDATE OF nativeSessionId ON agentSession WHEN NEW.nativeSessionId IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
					),
				);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "failed");
				const [row] = yield* sessions.list(session.workspaceId);
				return { types: (yield* storedEvents(session.id)).map((stored) => stored.type), row };
			}),
		);
		expect(result.types).not.toContain("session.started");
		expect(result.row?.nativeSessionId).toBeNull();
	});

	test("an agent process that dies mid-turn leaves its approval cancelled and its turn ended", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const codex: AgentAdapter = {
			...replay,
			startSession: () =>
				Effect.gen(function* () {
					const session = yield* makeAgentSession(replay.capabilities);
					yield* session.setNativeSessionId("thread-crash");
					return yield* session.start({
						startTurn: () =>
							session
								.requestApproval(
									{
										requestId: "approval-1",
										itemId: "cmd-1",
										kind: "command",
										summary: "bun test",
										reason: null,
										choices: ["allowOnce", "deny"],
									},
									() => Effect.void,
								)
								.pipe(
									Effect.andThen(Effect.sleep("50 millis")),
									Effect.andThen(session.fail(new AgentProtocolError({ message: "Codex exited.", cause: null }))),
								),
						steerTurn: () => Effect.succeed(true),
						interruptTurn: Effect.void,
						updateSettings: () => Effect.void,
						listCommands: Effect.succeed([]),
					});
				}),
		};
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					const failedTurns = Metric.snapshot.pipe(
						Effect.map((metrics) =>
							metrics.flatMap((metric) =>
								metric.type === "Histogram" && metric.attributes?.outcome === "failed" ? [metric.state.count] : [],
							),
						),
						Effect.map((counts) => counts.reduce((sum, count) => sum + Number(count), 0)),
					);
					const before = yield* failedTurns;
					yield* sessions.sendMessage(session.id, "first", [], false);
					yield* waitForStatus(session.id, "failed");
					return {
						events: (yield* storedEvents(session.id)).map((row) => row.payload).slice(-3),
						failedTurns: (yield* failedTurns) - before,
					};
				}),
			),
		);
		expect(result.events).toEqual([
			{ type: "approval.resolved", requestId: "approval-1", outcome: "cancelled" },
			{ type: "turn.completed", turnId: expect.any(String), result: { status: "interrupted" } },
			{ type: "error", message: "Codex exited.", willRetry: false },
		]);
		expect(result.failedTurns).toBe(1);
	});

	test("reverting to a message puts the files back as they were before it, but not while an agent works", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const repo = join(tempDir, "repo");
				yield* fs.writeFileString(join(repo, "notes.txt"), "before\n");
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				const events = yield* eventsUntil(session.id, -1, "user.message");
				const message = events.find((stored) => stored.event.type === "user.message")?.event;
				if (message?.type !== "user.message") return yield* Effect.die("no message");
				const messageId = message.itemId;

				// What the agent's turn changed.
				yield* fs.writeFileString(join(repo, "notes.txt"), "after\n");
				yield* fs.writeFileString(join(repo, "made-by-agent.ts"), "new\n");
				const preview = yield* sessions.previewRevert(session.id, messageId);
				const busy = yield* sessions.revertToMessage(session.id, messageId).pipe(Effect.flip);
				yield* sessions.respondToApproval(session.id, "0", "allowOnce");
				yield* waitForStatus(session.id, "idle");

				const reverted = yield* sessions.revertToMessage(session.id, messageId);
				return {
					preview,
					busy: busy._tag,
					reverted,
					notes: yield* fs.readFileString(join(repo, "notes.txt")),
					agentFileGone: !(yield* fs.exists(join(repo, "made-by-agent.ts"))),
					missing: (yield* sessions.previewRevert(session.id, "never-sent").pipe(Effect.flip))._tag,
				};
			}),
		);
		expect(result.preview).toEqual([
			{ path: "made-by-agent.ts", change: "added" },
			{ path: "notes.txt", change: "modified" },
		]);
		expect(result.busy).toBe("WorkspaceAgentsBusyError");
		expect(result.reverted).toEqual(result.preview);
		expect(result.notes).toBe("before\n");
		expect(result.agentFileGone).toBe(true);
		expect(result.missing).toBe("CheckpointNotFoundError");
	});

	test("moves through running, awaitingApproval, running and idle during an approved turn", async () => {
		const statuses = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const watched = yield* sessions.watch.pipe(
					Stream.filter((changed) => changed.id === session.id),
					Stream.map((changed) => changed.status),
					Stream.changes,
					Stream.dropWhile((status) => status === "idle"),
					Stream.takeUntil((status) => status === "idle"),
					Stream.runCollect,
					Effect.timeout("5 seconds"),
					Effect.forkChild,
				);
				yield* Effect.sleep("100 millis");
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.respondToApproval(session.id, "0", "allowOnce");
				return yield* Fiber.join(watched);
			}),
		);
		expect(statuses).toEqual(["running", "awaitingApproval", "running", "idle"]);
	});

	test("interrupt during an approval cancels it, then interrupts the turn", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.interrupt(session.id);
				const events = yield* eventsUntil(session.id, 4, "turn.completed");
				return {
					events: events.map((stored) => stored.event),
					status: yield* waitForStatus(session.id, "interrupted"),
				};
			}),
		);
		expect(result.events).toEqual([
			{ type: "approval.resolved", requestId: "0", outcome: "cancelled" },
			{ type: "turn.completed", turnId: "replay-0", result: { status: "interrupted" } },
		]);
		expect(result.status).toBe("interrupted");
	});

	test("a stop hands back a queued message with its images, and leaves it out of history and off disk", async () => {
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const fs = yield* FileSystem.FileSystem;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				const first = yield* sessions.sendMessage(session.id, "then commit", [image], false);
				const second = yield* sessions.sendMessage(session.id, "then commit", [image], false);
				expect(yield* sessions.changeQueuedMessage(session.id, first, { kind: "delete" })).toBe("deleted");
				expect(yield* sessions.changeQueuedMessage(session.id, first, { kind: "steer" })).toBe("missing");
				expect(yield* sessions.changeQueuedMessage(session.id, second, { kind: "steer" })).toBe("unavailable");
				expect(yield* sessions.changeQueuedMessage(session.id, second, { kind: "edit", text: "then review" })).toBe(
					"edited",
				);
				const dropped = yield* sessions.interrupt(session.id);
				yield* waitForStatus(session.id, "interrupted");
				const directory = join(tempDir, "data", "attachments", session.id);
				return {
					dropped,
					messages: (yield* storedEvents(session.id)).filter((row) => row.type === "user.message").length,
					files: (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [],
				};
			}),
		);
		expect(result.dropped).toEqual([{ text: "then review", images: [image] }]);
		expect(result.messages).toBe(1);
		expect(result.files).toEqual([]);
	});

	test("stopping a session with a queued message says it was not sent", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* sessions.sendMessage(session.id, "then commit", [], false);
				yield* sessions.stop(session.id);
				return yield* storedEvents(session.id);
			}),
		);
		expect(result.map((row) => row.payload)).toContainEqual(
			unsentNotice([{ id: "", text: "then commit", images: [] }]),
		);
		expect(result.filter((row) => row.type === "user.message")).toHaveLength(1);
	});

	describe("a stop the agent refuses", () => {
		// A turn that keeps running, and an agent that fails every interrupt.
		const replay = makeReplayAdapter(commandWithApproval);
		const codex: AgentAdapter = {
			...replay,
			startSession: () =>
				Effect.gen(function* () {
					const session = yield* makeAgentSession(replay.capabilities);
					yield* session.setNativeSessionId("thread-stuck");
					return yield* session.start({
						startTurn: () => session.emit({ type: "message.completed", itemId: "working", text: "working" }),
						steerTurn: () => Effect.succeed(false),
						interruptTurn: Effect.fail(new AgentProtocolError({ message: "No active turn", cause: null })),
						updateSettings: () => Effect.void,
						listCommands: Effect.succeed([]),
					});
				}),
		};
		const run = <A, E>(program: (sessionId: string) => Effect.Effect<A, E, Services>) =>
			runInTempDir((tempDir) =>
				withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const session = yield* addSession(tempDir);
						yield* sessions.sendMessage(session.id, "first", [], false);
						// The first turn has started once its message and output are stored, so the next message waits.
						yield* waitForStored(session.id, 3);
						yield* sessions.sendMessage(session.id, "then commit", [], false);
						return yield* program(session.id);
					}),
				),
			);

		test("still hands back the queued messages", async () => {
			const dropped = await run((sessionId) =>
				Effect.flatMap(SessionService, (sessions) => sessions.interrupt(sessionId)),
			);
			expect(dropped).toEqual([{ text: "then commit", images: [] }]);
		});

		test("still says which queued messages were not sent when it stops the session", async () => {
			const events = await run((sessionId) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.stop(sessionId);
					return yield* storedEvents(sessionId);
				}),
			);
			expect(events.map((row) => row.payload)).toContainEqual(
				unsentNotice([{ id: "", text: "then commit", images: [] }]),
			);
		});
	});

	test("switches providers in place only between turns and never resumes another provider", async () => {
		const codex = spyOn(makeReplayAdapter(commandWithApproval));
		const replay = makeReplayAdapter({ ...commandWithApproval, kind: "claude" });
		const contexts: Array<string | undefined> = [];
		const claude = spyOn({
			...replay,
			startSession: (input) =>
				Effect.map(replay.startSession(input), (handle) => ({
					...handle,
					sendMessage: (message, options) => {
						contexts.push(message.priorConversation);
						return handle.sendMessage(message, options);
					},
				})),
		});
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ codex: codex.spy, claude: claude.spy }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const { id, workspaceId } = yield* addSession(tempDir);
					yield* sessions.setApiKey("claude", Redacted.make("sk-ant-test"));
					yield* sessions.setAuthMode("claude", "apiKey");
					const change = (agent: AgentKind) =>
						sessions.updateSettings(id, { model: "replay", effort: null, mode: "fullAccess" }, agent);
					yield* sessions.sendMessage(id, "first prompt", [], false);
					yield* waitForStatus(id, "awaitingApproval");
					expect((yield* Effect.flip(change("claude")))._tag).toBe("ProviderChangeError");
					yield* sessions.respondToApproval(id, "0", "allowOnce");
					yield* waitForStatus(id, "idle");
					const history = yield* storedEvents(id);
					expect(yield* change("claude")).toMatchObject({
						id,
						agent: "claude",
						authMode: "apiKey",
						mode: "ask",
						nativeSessionId: null,
					});
					expect(yield* storedEvents(id)).toEqual(history);
					yield* sessions.listCommands(id);
					yield* sessions.stop(id);
					yield* sessions.sendMessage(id, "second prompt", [], false);
					yield* waitForStatus(id, "awaitingApproval");
					expect(contexts[0]).toContain("first prompt");
					expect(contexts[0]).not.toContain("second prompt");
					yield* sessions.stop(id);
					expect((yield* change("codex")).authMode).toBe("subscription");
					yield* sessions.sendMessage(id, "third prompt", [], false);
					yield* waitForStatus(id, "awaitingApproval");
					expect(yield* sessions.list(workspaceId)).toHaveLength(1);
					expect(claude.inputs.map((input) => input.resumeId)).toEqual([undefined, undefined]);
					expect(codex.inputs.map((input) => input.resumeId)).toEqual([undefined, undefined]);
				}),
			),
		);
	});

	test("a new agent gets the recent messages and commands, and the chat shows the handoff once", async () => {
		const contexts: Array<string> = [];
		const agent = (kind: AgentKind): AgentAdapter => {
			const replay = makeReplayAdapter({ ...commandWithApproval, kind });
			return {
				...replay,
				startSession: (input) =>
					Effect.map(replay.startSession(input), (handle) => ({
						...handle,
						sendMessage: (message, options) => {
							contexts.push(message.priorConversation ?? "");
							return handle.sendMessage(message, options);
						},
					})),
			};
		};
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ codex: agent("codex"), claude: agent("claude") }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const database = yield* LocalDatabase;
					const { id } = yield* addSession(tempDir);
					const change = (kind: AgentKind) =>
						sessions.updateSettings(id, { model: "replay", effort: null, mode: "ask" }, kind);
					const send = (text: string) =>
						sessions
							.sendMessage(id, text, [], false)
							.pipe(Effect.andThen(waitForStatus(id, "awaitingApproval")), Effect.andThen(sessions.stop(id)));
					// Stored behind what the chat holds, while no agent runs.
					const store = (events: ReadonlyArray<AgentEvent>) =>
						Effect.gen(function* () {
							const next = (yield* storedEvents(id)).length;
							yield* database.query((db) =>
								db.insert(sessionEvent).values(
									events.map((event, index) => ({
										id: `extra-${next + index}`,
										sessionId: id,
										sequence: next + index,
										type: event.type,
										payload: event,
										createdAt: "",
									})),
								),
							);
						});
					const command = (itemId: string, output: string): AgentEvent => ({
						type: "tool.completed",
						itemId,
						tool: { kind: "command", command: "bun test", cwd: null },
						status: "failed",
						output,
					});

					// A switch before the first message hands nothing over.
					yield* change("claude");
					yield* change("codex");
					yield* send("first prompt");
					yield* store([command("long", `START${"x".repeat(5000)}1 fail`), command("short", "2 pass")]);
					// Trying another agent without a message leaves no trace.
					yield* change("claude");
					yield* change("codex");
					yield* change("claude");
					yield* send("second prompt");
					yield* send("third prompt");

					const payloads = (yield* storedEvents(id)).map((row) => row.payload);
					const handoff = {
						type: "context.handedOff",
						from: { agent: "codex", model: "replay" },
						to: { agent: "claude", model: "replay" },
					};
					const at = payloads.findIndex((payload) => isDeepStrictEqual(payload, handoff));
					expect(payloads[at + 1]).toMatchObject({ type: "user.message", text: "second prompt" });
					expect((yield* storedEvents(id)).filter((row) => row.type === "context.handedOff")).toHaveLength(1);
					expect(contexts[0]).toBe("");
					expect(contexts[1]).toContain("first prompt");
					expect(contexts[1]).toContain("[truncated]\\nxxx");
					expect(contexts[1]).toContain('1 fail"');
					expect(contexts[1]).toContain('"status":"failed","output":"2 pass"');
					expect(contexts[1]).not.toContain("START");
					expect(contexts[1]?.length).toBeLessThan(3000);
					expect(contexts[2]).toBe("");

					// Messages come first, so commands only get the space they leave.
					yield* store([
						...Array.from(
							{ length: 10 },
							(_, index): AgentEvent => ({
								type: "message.completed",
								itemId: `reply-${index}`,
								text: `reply ${index} ${"y".repeat(7800)}`,
							}),
						),
						command("late", "3 pass"),
					]);
					yield* change("codex");
					yield* send("fourth prompt");
					expect(contexts[3]?.length).toBeLessThanOrEqual(48_000);
					expect(contexts[3]?.match(/reply \d/g)).toEqual([
						"reply 4",
						"reply 5",
						"reply 6",
						"reply 7",
						"reply 8",
						"reply 9",
					]);
					expect(contexts[3]).not.toContain("3 pass");
				}),
			),
		);
	});

	test("names the model that worked last, and hands over again when the new agent never worked", async () => {
		const contexts: Array<string> = [];
		const codex = makeReplayAdapter(commandWithApproval);
		const failing = makeReplayAdapter({
			kind: "claude",
			nativeSessionId: "claude",
			turns: [[{ type: "turn.completed", turnId: "t", result: { status: "failed", message: "Overloaded" } }]],
		});
		const claude = spyOn({
			...failing,
			startSession: (input) =>
				Effect.map(failing.startSession(input), (handle) => ({
					...handle,
					sendMessage: (message, options) => {
						contexts.push(message.priorConversation ?? "");
						return handle.sendMessage(message, options);
					},
				})),
		});
		const listModels: AgentAdapter["listModels"] = (input) =>
			Effect.map(codex.listModels(input), (found) => ({
				...found,
				models: found.models.flatMap((model) => [model, { ...model, id: "other" }]),
			}));
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ codex: { ...codex, listModels }, claude: claude.spy }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const { id } = yield* addSession(tempDir);
					const change = (agent: AgentKind, model: string) =>
						sessions.updateSettings(id, { model, effort: null, mode: "ask" }, agent);
					yield* sessions.sendMessage(id, "first prompt", [], false);
					yield* waitForStatus(id, "awaitingApproval");
					yield* sessions.stop(id);
					// Picked, but never sent anything.
					yield* change("codex", "other");
					yield* change("claude", "replay");
					for (const prompt of ["second prompt", "third prompt"]) {
						yield* sessions.sendMessage(id, prompt, [], false);
						yield* waitForStatus(id, "failed");
						yield* sessions.stop(id);
					}
					expect(contexts[0]).toContain("first prompt");
					expect(contexts[1]).toContain("first prompt");
					expect(claude.inputs.map((input) => input.resumeId)).toEqual([undefined, undefined]);
					const handoffs = (yield* storedEvents(id)).filter((row) => row.type === "context.handedOff");
					expect(handoffs.map((row) => row.payload)).toMatchObject([
						{ from: { agent: "codex", model: "replay" }, to: { agent: "claude", model: "replay" } },
					]);

					// A copy that ends before Claude got a message does not name it, and a whole copy does.
					yield* change("codex", "replay");
					const second = (yield* storedEvents(id))
						.map((row) => Schema.decodeUnknownSync(AgentEvent)(row.payload))
						.find((event) => event.type === "user.message" && event.text === "second prompt");
					const before = second?.type === "user.message" ? second.itemId : "";
					for (const [cut, expected] of [
						[before, 0],
						[null, 1],
					] as const) {
						const copy = yield* sessions.fork(id, cut);
						yield* sessions.sendMessage(copy.id, "in the copy", [], false);
						yield* waitForStatus(copy.id, "awaitingApproval");
						const lines = (yield* storedEvents(copy.id)).filter((row) => row.type === "context.handedOff");
						expect(lines).toHaveLength(expected);
					}
				}),
			),
		);
	});

	test("a task run keeps its provider even while idle", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const { id, workspaceId } = yield* addSession(tempDir);
				const database = yield* LocalDatabase;
				yield* database.query((db) =>
					db.insert(task).values({ id: "task", workspaceId, status: "running", state: { sessionId: id } }),
				);
				yield* database.query((db) =>
					db.insert(taskRun).values({
						taskId: "task",
						attempt: 1,
						sessionId: id,
						workspaceId,
						status: "running",
						startedAt: "now",
						updatedAt: "now",
						result: "",
					}),
				);
				expect(
					(yield* Effect.flip(sessions.updateSettings(id, { model: "replay", effort: null, mode: "ask" }, "claude")))
						._tag,
				).toBe("ProviderChangeError");
				expect((yield* sessions.list(workspaceId))[0]?.agent).toBe("codex");
			}),
		);
	});

	test("stopSession ends the process and the next message resumes with the native id", async () => {
		const codex = spyOn(makeReplayAdapter(commandWithApproval));
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex: codex.spy }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
					yield* sessions.stop(session.id);
					const afterStop = yield* statusOf(session.id);
					const events = yield* storedEvents(session.id);
					yield* sessions.sendMessage(session.id, "go on", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
					return { afterStop, lastType: events.at(-1)?.type, workspace: session.workspaceId };
				}),
			),
		);
		expect(result.afterStop).toBe("interrupted");
		expect(result.lastType).toBe("turn.completed");
		expect(codex.inputs.map((input) => input.resumeId)).toEqual([undefined, "thread-replay"]);
		expect(codex.inputs[0]).toMatchObject({
			model: "replay",
			trustProjectSettings: false,
			auth: { mode: "subscription" },
		});
	});

	test("releases an expired idle process and resumes it while a pending approval stays live", async () => {
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const released = yield* Deferred.make<void>();
				const replay = replayModels("idle");
				const codex = spyOn({
					...replay,
					startSession: (input) =>
						replay
							.startSession(input)
							.pipe(
								Effect.tap(() =>
									input.model === "idle"
										? Effect.addFinalizer(() => Deferred.succeed(released, undefined))
										: Effect.void,
								),
							),
				});
				yield* withServices(
					join(tempDir, "data"),
					testAgentServices({
						claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
						codex: codex.spy,
					}),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspace = yield* addWorkspace(tempDir);
						const idle = yield* sessions.create({
							workspaceId: workspace.id,
							agent: "codex",
							model: "idle",
							effort: null,
						});
						const busy = yield* sessions.create({
							workspaceId: workspace.id,
							agent: "codex",
							model: "replay",
							effort: null,
						});
						for (const session of [idle, busy]) {
							yield* sessions.sendMessage(session.id, "run the tests", [], false);
							yield* TestClock.withLive(waitForStatus(session.id, "awaitingApproval"));
						}
						yield* TestClock.adjust("4 minutes");
						yield* sessions.respondToApproval(idle.id, "0", "allowOnce");
						yield* TestClock.withLive(waitForStatus(idle.id, "idle"));
						yield* TestClock.adjust("4 minutes");
						expect(yield* Deferred.isDone(released)).toBe(false);
						yield* TestClock.adjust("1 minute");
						yield* TestClock.withLive(Deferred.await(released).pipe(Effect.timeout("1 second")));
						expect(yield* statusOf(idle.id)).toBe("idle");
						yield* sessions.respondToApproval(busy.id, "0", "allowOnce");
						yield* sessions.sendMessage(idle.id, "run again", [], false);
						yield* TestClock.withLive(waitForStatus(idle.id, "awaitingApproval"));
						expect(codex.inputs.map((input) => input.resumeId)).toEqual([undefined, undefined, "thread-replay"]);
					}),
				);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("says once that a working agent went quiet, never while it waits on the user, and clears it on the next event", async () => {
		const tool = { kind: "command", command: "make", cwd: null } as const;
		const approval = commandWithApproval.turns.flat().find((event) => event.type === "approval.requested");
		if (approval === undefined) throw new Error("The recording asks for no approval.");
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const finish = yield* Deferred.make<void>();
				const codex = makeReplayAdapter(
					{
						...commandWithApproval,
						turns: [
							[
								{ type: "tool.started", itemId: "build", tool },
								{ type: "tool.completed", itemId: "build", tool, status: "completed", output: null },
								approval,
								{ type: "turn.completed", turnId: "t1", result: { status: "completed" } },
							],
						],
					},
					{
						beforeEvent: (event) =>
							event.type === "tool.completed"
								? Deferred.await(finish)
								: event.type === "turn.completed"
									? Effect.never
									: Effect.void,
						steerTurn: () => Effect.succeed(true),
					},
				);
				yield* withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const { id, workspaceId } = yield* addSession(tempDir);
						// What a client that starts watching now is told first.
						const shown = Effect.map(Stream.runHead(sessions.watch), (first) => Option.getOrUndefined(first));
						yield* sessions.sendMessage(id, "build it", [], false);
						yield* TestClock.withLive(waitForStored(id, 3));
						const before = yield* shown;
						const since = DateTime.formatIso(yield* DateTime.now);
						const changes: Array<unknown> = [];
						yield* sessions.watch.pipe(
							Stream.runForEach((session) => Effect.sync(() => changes.push(session.quiet))),
							Effect.forkScoped,
						);

						yield* TestClock.adjust("9 minutes");
						expect((yield* shown)?.quiet).toBeUndefined();
						yield* TestClock.adjust("5 minutes");
						// The same row as before, so nothing was stored.
						expect(yield* shown).toMatchObject({ updatedAt: before?.updatedAt, quiet: { since, command: true } });
						yield* Deferred.succeed(finish, undefined);
						yield* TestClock.withLive(waitForStatus(id, "awaitingApproval"));
						expect(changes.filter((quiet) => quiet !== undefined)).toEqual([{ since, command: true }]);

						yield* TestClock.adjust("30 minutes");
						expect((yield* shown)?.quiet).toBeUndefined();
						yield* sessions.respondToApproval(id, "0", "allowOnce");
						yield* TestClock.withLive(waitForStatus(id, "running"));
						yield* TestClock.adjust("11 minutes");
						expect((yield* sessions.list(workspaceId))[0]?.quiet).toMatchObject({ command: false });
					}).pipe(Effect.scoped),
				);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("archiving stops agents in parallel and leaves other workspaces responsive", async () => {
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const stopping = yield* Queue.unbounded<string>();
				const release = yield* Deferred.make<void>();
				const replay = replayModels("first", "second");
				const codex: AgentAdapter = {
					...replay,
					startSession: (input) =>
						replay.startSession(input).pipe(
							Effect.map((handle) => ({
								...handle,
								interrupt: Queue.offer(stopping, input.model).pipe(
									Effect.andThen(Deferred.await(release)),
									Effect.andThen(handle.interrupt),
								),
							})),
						),
				};
				yield* withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspaces = yield* WorkspaceService;
						const workspace = yield* addWorkspace(tempDir);
						const otherWorkspace = yield* workspaces.create({
							kind: "worktree",
							projectId: workspace.projectId,
							name: "other",
						});
						for (const model of ["first", "second"]) {
							const session = yield* sessions.create({
								workspaceId: workspace.id,
								agent: "codex",
								model,
								effort: null,
							});
							yield* sessions.sendMessage(session.id, "run the tests", [], false);
							yield* waitForStatus(session.id, "awaitingApproval");
						}
						const other = yield* sessions.create({
							workspaceId: otherWorkspace.id,
							agent: "codex",
							model: "replay",
							effort: null,
						});
						const archiving = yield* workspaces.archive(workspace.id, { force: false }).pipe(Effect.forkChild);
						yield* Effect.gen(function* () {
							const models = [yield* Queue.take(stopping), yield* Queue.take(stopping)];
							expect(models.sort()).toEqual(["first", "second"]);
							yield* sessions.sendMessage(other.id, "run the tests", [], false);
							yield* waitForStatus(other.id, "awaitingApproval");
						}).pipe(Effect.timeout("2 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)));
						expect((yield* Fiber.join(archiving)).status).toBe("archived");
					}),
				);
			}),
		);
	});

	test("a session created while its workspace is being archived is refused and never stored", async () => {
		const result = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const stopping = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				const replay = makeReplayAdapter(commandWithApproval);
				// An agent that takes its time to stop, so the archive is under way while the create arrives.
				const codex: AgentAdapter = {
					...replay,
					startSession: (input) =>
						replay.startSession(input).pipe(
							Effect.map((handle) => ({
								...handle,
								interrupt: Deferred.succeed(stopping, undefined).pipe(
									Effect.andThen(Deferred.await(release)),
									Effect.andThen(handle.interrupt),
								),
							})),
						),
				};
				return yield* withServices(
					join(tempDir, "data"),
					testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspaces = yield* WorkspaceService;
						const busy = yield* addSession(tempDir);
						yield* sessions.sendMessage(busy.id, "run the tests", [], false);
						yield* waitForStatus(busy.id, "awaitingApproval");
						const archiving = yield* workspaces.archive(busy.workspaceId, { force: false }).pipe(Effect.forkChild);
						yield* Deferred.await(stopping);
						const creating = yield* sessions
							.create({ workspaceId: busy.workspaceId, agent: "codex", model: "replay", effort: null })
							.pipe(Effect.flip, Effect.forkChild);
						// Give the create every chance to run its check and insert before the archive ends.
						yield* Effect.sleep("100 millis");
						yield* Deferred.succeed(release, undefined);
						yield* Fiber.join(archiving);
						return { error: yield* Fiber.join(creating), sessions: yield* sessions.list(busy.workspaceId) };
					}),
				);
			}),
		);
		expect(result.error._tag).toBe("WorkspaceNotFoundError");
		expect(result.sessions.length).toBe(1);
	});

	test("archiving a workspace stops its agent processes", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "run the tests", [], false);
				yield* waitForStatus(session.id, "awaitingApproval");
				yield* Effect.flatMap(WorkspaceService, (workspaces) =>
					workspaces.archive(session.workspaceId, { force: false }),
				);
				return {
					status: yield* statusOf(session.id),
					approval: yield* Effect.flip(sessions.respondToApproval(session.id, "0", "allowOnce")),
					message: yield* Effect.flip(sessions.sendMessage(session.id, "one more thing", [], false)),
				};
			}),
		);
		expect(result.status).toBe("interrupted");
		expect(result.approval._tag).toBe("ApprovalNotFoundError");
		expect(result.message._tag).toBe("WorkspaceArchivedError");
	});

	test("a forced archive keeps files an agent writes while it is being stopped", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		// An agent that saves one last file when it is interrupted, after the archive checked the folder.
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) =>
				Effect.map(replay.startSession(input), (handle) => ({
					...handle,
					interrupt: Effect.promise(() => Bun.write(join(input.cwd, "late.txt"), "late")).pipe(
						Effect.andThen(handle.interrupt),
					),
				})),
		};
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const workspaces = yield* WorkspaceService;
					const inPlace = yield* addWorkspace(tempDir);
					const workspace = yield* workspaces.create({ kind: "worktree", projectId: inPlace.projectId, name: "late" });
					const session = yield* sessions.create({
						workspaceId: workspace.id,
						agent: "codex",
						model: "replay",
						effort: null,
					});
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
					const archived = yield* workspaces.archive(workspace.id, { force: true });
					const stashes = yield* runGit(join(tempDir, "repo"), ["stash", "list"]);
					return { status: archived.status, stashes };
				}),
			),
		);
		expect(result.status).toBe("archived");
		expect(result.stashes).toContain("octopus-archive/");
	});

	test("stores sent images privately, records only their ids, and deletes them on archive", async () => {
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const fs = yield* FileSystem.FileSystem;
				const session = yield* addSession(tempDir);
				yield* sessions.sendMessage(session.id, "look", [image], false);
				const [, stored] = yield* waitForStored(session.id, 2);
				const event = Schema.decodeUnknownSync(AgentEvent)(stored?.payload);
				const attachmentId = event.type === "user.message" ? (event.attachments[0]?.id ?? "") : "";
				const path = join(tempDir, "data", "attachments", session.id, attachmentId);
				const mode = ((yield* fs.stat(path)).mode & 0o777).toString(8);
				const served = yield* sessions.getAttachment(session.id, attachmentId);
				const unknown = yield* Effect.flip(sessions.getAttachment(session.id, "../../octopus.db"));
				yield* Effect.flatMap(WorkspaceService, (workspaces) =>
					workspaces.archive(session.workspaceId, { force: false }),
				);
				return { event, mode, served, unknown, removed: !(yield* fs.exists(path)) };
			}),
		);
		expect(result.event).toMatchObject({
			type: "user.message",
			text: "look",
			attachments: [{ mediaType: "image/png" }],
		});
		expect(JSON.stringify(result.event)).not.toContain(image.base64);
		expect(result.mode).toBe("600");
		expect(result.served).toEqual(image);
		expect(result.unknown._tag).toBe("AttachmentNotFoundError");
		expect(result.removed).toBe(true);
	});

	test("stores a lookup row with each sent image, and serves it only to its own session", async () => {
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const database = yield* LocalDatabase;
				const session = yield* addSession(tempDir);
				const other = yield* sessions.create({
					workspaceId: session.workspaceId,
					agent: "codex",
					model: "replay",
					effort: null,
				});
				yield* sessions.sendMessage(session.id, "look", [image], false);
				yield* waitForStored(session.id, 2);
				const lookups = yield* database.query((db) => db.select().from(sessionAttachment));
				const attachmentId = lookups[0]?.id ?? "";
				return {
					lookups,
					served: yield* sessions.getAttachment(session.id, attachmentId),
					elsewhere: yield* Effect.flip(sessions.getAttachment(other.id, attachmentId)),
				};
			}),
		);
		expect(result.lookups.map(({ mediaType }) => mediaType)).toEqual(["image/png"]);
		expect(result.served).toEqual(image);
		expect(result.elsewhere._tag).toBe("AttachmentNotFoundError");
	});

	test("keeps sent images when archiving the workspace fails", async () => {
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const workspaces = yield* WorkspaceService;
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				const project = yield* Effect.flatMap(ProjectService, (projects) => projects.add(path));
				const created = yield* workspaces.create({ kind: "worktree", projectId: project.id, name: "feature" });
				const session = yield* sessions.create({
					workspaceId: created.id,
					agent: "codex",
					model: "replay",
					effort: null,
				});
				yield* sessions.sendMessage(session.id, "look", [image], false);
				const [, stored] = yield* waitForStored(session.id, 2);
				const event = Schema.decodeUnknownSync(AgentEvent)(stored?.payload);
				const attachmentId = event.type === "user.message" ? (event.attachments[0]?.id ?? "") : "";
				// A locked worktree refuses `git worktree remove`, so the archive fails.
				yield* runGit(path, ["worktree", "lock", created.path]);
				const failed = yield* Effect.flip(workspaces.archive(created.id, { force: false }));
				return {
					failed,
					status: (yield* workspaces.get(created.id)).status,
					served: yield* sessions.getAttachment(session.id, attachmentId),
				};
			}),
		);
		expect(result.failed._tag).toBe("WorktreeRemoveError");
		expect(result.status).toBe("active");
		expect(result.served).toEqual(image);
	});

	test("a refused credential fails the session and says to fix the credential", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const codex: AgentAdapter = {
			...replay,
			startSession: () =>
				Effect.gen(function* () {
					const session = yield* makeAgentSession(replay.capabilities);
					yield* session.setNativeSessionId("thread-auth");
					return yield* session.start({
						startTurn: () => session.fail(new AgentAuthError({ agent: "codex", cause: "401 Unauthorized" })),
						steerTurn: () => Effect.succeed(true),
						interruptTurn: Effect.void,
						updateSettings: () => Effect.void,
						listCommands: Effect.succeed([]),
					});
				}),
		};
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					yield* sessions.sendMessage(session.id, "first", [], false);
					yield* waitForStatus(session.id, "failed");
					return (yield* storedEvents(session.id)).at(-1)?.payload;
				}),
			),
		);
		expect(result).toEqual({
			type: "error",
			message:
				"Codex refused its credential. Update the API key or sign in again in Settings, then send your message again.",
			willRetry: false,
		});
	});

	test("a steer that reaches the agent after its turn ended runs as the next turn", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const finish = Effect.runSync(Deferred.make<void>());
		let turns = 0;
		// The first turn is still running when the steer is sent, but the agent ends it before the steer lands, as
		// Codex refuses a turn/steer for a turn that just completed.
		const codex: AgentAdapter = {
			...replay,
			capabilities: { ...replay.capabilities, steerWhileRunning: true },
			startSession: () =>
				Effect.gen(function* () {
					const session = yield* makeAgentSession({ ...replay.capabilities, steerWhileRunning: true });
					yield* session.setNativeSessionId("thread-steer");
					return yield* session.start({
						startTurn: () =>
							Effect.gen(function* () {
								turns++;
								const turnId = `turn-${turns}`;
								yield* session.emit({ type: "message.completed", itemId: turnId, text: "working" });
								if (turns === 1) yield* Deferred.await(finish);
								yield* session.emit({ type: "turn.completed", turnId, result: { status: "completed" } });
							}),
						steerTurn: () => Effect.fail(new AgentProtocolError({ message: "No active turn to steer", cause: null })),
						interruptTurn: Effect.void,
						updateSettings: () => Effect.void,
						listCommands: Effect.succeed([]),
					});
				}),
		};
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const fs = yield* FileSystem.FileSystem;
					const session = yield* addSession(tempDir);
					yield* sessions.sendMessage(session.id, "first", [], false);
					yield* waitForStored(session.id, 3);
					yield* sessions.sendMessage(session.id, "steer", [image], true);
					yield* Deferred.succeed(finish, undefined);
					const stored = yield* waitForStored(session.id, 7);
					yield* waitForStatus(session.id, "idle");
					return {
						messages: stored.flatMap((row) => {
							const event = Schema.decodeUnknownSync(AgentEvent)(row.payload);
							return event.type === "user.message" ? [[event.text, event.attachments.length]] : [];
						}),
						types: stored.map((row) => row.type),
						files: yield* fs.readDirectory(join(tempDir, "data", "attachments", session.id)),
					};
				}),
			),
		);
		expect(result.types).toEqual([
			"session.started",
			"user.message",
			"message.completed",
			"turn.completed",
			"user.message",
			"message.completed",
			"turn.completed",
		]);
		expect(result.messages).toEqual([
			["first", 0],
			["steer", 1],
		]);
		expect(result.files.length).toBe(1);
	});

	test("a send cancelled before the agent takes it leaves the session idle and no image on disk", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		// An agent that never accepts the message, like a client that disconnects mid-send.
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) =>
				Effect.map(replay.startSession(input), (handle) => ({ ...handle, sendMessage: () => Effect.never })),
		};
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const fs = yield* FileSystem.FileSystem;
					const session = yield* addSession(tempDir);
					const send = yield* Effect.forkChild(sessions.sendMessage(session.id, "hello", [image], false));
					yield* waitForStatus(session.id, "running");
					yield* Fiber.interrupt(send);
					yield* waitForStatus(session.id, "idle");
					const directory = join(tempDir, "data", "attachments", session.id);
					return (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [];
				}),
			),
		);
		expect(result).toEqual([]);
	});

	test("a message whose second image cannot be stored leaves no image on disk", async () => {
		const image = { mediaType: "image/png", base64: Buffer.from("png bytes").toString("base64") } as const;
		const broken = { mediaType: "image/png", base64: "not base64!" } as const;
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const fs = yield* FileSystem.FileSystem;
				const session = yield* addSession(tempDir);
				yield* Effect.flip(sessions.sendMessage(session.id, "look", [image, broken], false));
				const directory = join(tempDir, "data", "attachments", session.id);
				return (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [];
			}),
		);
		expect(result).toEqual([]);
	});

	test("refuses images for a model that cannot read them", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const { models } = await Effect.runPromise(replay.listModels({ mode: "subscription" }));
		const codex: AgentAdapter = {
			...replay,
			listModels: () =>
				Effect.succeed({
					models: models.map((model) => ({ ...model, supportsImages: false })),
					defaultModel: "replay",
				}),
		};
		const error = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const session = yield* addSession(tempDir);
					const sessions = yield* SessionService;
					return yield* Effect.flip(
						sessions.sendMessage(session.id, "look", [{ mediaType: "image/png", base64: "aGk=" }], false),
					);
				}),
			),
		);
		expect(error._tag).toBe("ImagesNotSupportedError");
	});

	test("stores model and effort and hands changes to the running agent", async () => {
		const replay = replayModels("other");
		const changes: Array<unknown> = [];
		const inputs: Array<StartSessionInput> = [];
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) =>
				Effect.map(replay.startSession(input), (handle) => {
					inputs.push(input);
					return { ...handle, updateSettings: (settings) => Effect.sync(() => void changes.push(settings)) };
				}),
		};
		const updated = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const workspace = yield* addWorkspace(tempDir);
					const session = yield* sessions.create({
						workspaceId: workspace.id,
						agent: "codex",
						model: "replay",
						effort: "low",
					});
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					return yield* sessions.updateSettings(session.id, { model: "other", effort: "high", mode: "ask" });
				}),
			),
		);
		expect(inputs[0]).toMatchObject({ model: "replay", effort: "low" });
		expect(changes).toEqual([{ model: "other", effort: "high", mode: "ask" }]);
		expect(updated).toMatchObject({ model: "other", effort: "high" });
	});

	test("a session starts in its agent's default mode, and one stored without a mode reads as it", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* Effect.flatMap(LocalDatabase, (database) =>
					database.query((db) => db.update(agentSession).set({ mode: null }).where(eq(agentSession.id, session.id))),
				);
				const [listed] = yield* sessions.list(session.workspaceId);
				return { session, listed };
			}),
		);
		expect(result.session.mode).toBe("ask");
		expect(result.listed?.mode).toBe("ask");
	});

	test("refuses a mode the agent does not offer, and full access until the project is trusted", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				const settings = (mode: AgentMode) =>
					sessions.updateSettings(session.id, { model: "replay", effort: null, mode });
				const notOffered = yield* Effect.flip(settings("auto"));
				const untrusted = yield* Effect.flip(settings("fullAccess"));
				const workspace = yield* Effect.flatMap(WorkspaceService, (workspaces) => workspaces.get(session.workspaceId));
				yield* Effect.flatMap(ProjectService, (projects) => projects.setTrust(workspace.projectId, true));
				const trusted = yield* settings("fullAccess");
				return { notOffered, untrusted, trusted };
			}),
		);
		expect(result.notOffered).toMatchObject({ _tag: "ModeNotAllowedError", mode: "auto", reason: "notOffered" });
		expect(result.untrusted).toMatchObject({
			_tag: "ModeNotAllowedError",
			mode: "fullAccess",
			reason: "untrustedProject",
		});
		expect(result.trusted.mode).toBe("fullAccess");
	});

	test("never trusts a fork's pull request, even in a trusted project", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const inputs: Array<StartSessionInput> = [];
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) => Effect.tap(replay.startSession(input), () => Effect.sync(() => void inputs.push(input))),
		};
		const refused = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const workspace = yield* addWorkspace(tempDir);
					yield* Effect.flatMap(ProjectService, (projects) => projects.setTrust(workspace.projectId, true));
					const start = (fromFork: boolean) =>
						Effect.gen(function* () {
							yield* Effect.flatMap(LocalDatabase, (database) =>
								database.query((db) =>
									db.update(workspaceTable).set({ fromFork }).where(eq(workspaceTable.id, workspace.id)),
								),
							);
							const session = yield* sessions.create({
								workspaceId: workspace.id,
								agent: "codex",
								model: "replay",
								effort: null,
							});
							yield* sessions.sendMessage(session.id, "run the tests", [], false);
							return session;
						});
					yield* start(false);
					const fork = yield* start(true);
					return yield* Effect.flip(
						sessions.updateSettings(fork.id, { model: "replay", effort: null, mode: "fullAccess" }),
					);
				}),
			),
		);
		expect(inputs.map((input) => input.trustProjectSettings)).toEqual([true, false]);
		expect(refused).toMatchObject({ _tag: "ModeNotAllowedError", mode: "fullAccess", reason: "fork" });
	});

	test("does not trust a project folder that was switched to a fork's branch after the workspace was made", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const inputs: Array<StartSessionInput> = [];
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) => Effect.tap(replay.startSession(input), () => Effect.sync(() => void inputs.push(input))),
		};
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const workspace = yield* addWorkspace(tempDir);
					yield* Effect.flatMap(ProjectService, (projects) => projects.setTrust(workspace.projectId, true));
					// What `gh pr checkout` of a fork's pull request leaves behind.
					yield* runGit(workspace.path, ["config", "branch.main.remote", "https://github.com/someone/fork.git"]);
					const session = yield* sessions.create({
						workspaceId: workspace.id,
						agent: "codex",
						model: "replay",
						effort: null,
					});
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
				}),
			),
		);
		expect(inputs.map((input) => input.trustProjectSettings)).toEqual([false]);
	});

	test("keeps the mode the agent switches to by itself", async () => {
		const codex = makeReplayAdapter({
			kind: "codex",
			nativeSessionId: "replay-mode",
			turns: [
				[
					{ type: "mode.changed", mode: "ask" },
					{ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } },
				],
			],
		});
		const mode = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					yield* sessions.updateSettings(session.id, { model: "replay", effort: null, mode: "plan" });
					yield* sessions.sendMessage(session.id, "make a plan", [], false);
					yield* waitForStatus(session.id, "idle");
					const [listed] = yield* sessions.list(session.workspaceId);
					return listed?.mode;
				}),
			),
		);
		expect(mode).toBe("ask");
	});

	test("keeps the stored settings when the running agent refuses the change", async () => {
		const replay = replayModels("other");
		const codex: AgentAdapter = {
			...replay,
			startSession: (input) =>
				Effect.map(replay.startSession(input), (handle) => ({
					...handle,
					updateSettings: () => Effect.fail(new AgentProtocolError({ message: "Unknown model", cause: null })),
				})),
		};
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const session = yield* addSession(tempDir);
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					const error = yield* Effect.flip(
						sessions.updateSettings(session.id, { model: "other", effort: "high", mode: "ask" }),
					);
					const [row] = yield* sessions.list(session.workspaceId);
					return { error, row };
				}),
			),
		);
		expect(result.error._tag).toBe("AgentProtocolError");
		expect(result.row).toMatchObject({ model: "replay", effort: null });
	});

	test("Claude in API key mode needs a key before it starts", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				yield* sessions.setAuthMode("claude", "apiKey");
				const session = yield* addSession(tempDir, "claude");
				return yield* Effect.flip(sessions.sendMessage(session.id, "hi", [], false));
			}),
		);
		expect(error).toMatchObject({
			_tag: "AgentUnavailableError",
			agent: "claude",
			availability: { status: "needsApiKey" },
		});
	});

	test("isolated accounts keep independent homes, catalogs and bindings across concurrent starts", async () => {
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const dataDir = join(tempDir, "data");
				const homes: string[] = [];
				const adapter = makeReplayAdapter(commandWithApproval);
				const agents = testAgentServices({
					claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
					codex: {
						...adapter,
						startSession: (input) => {
							if (input.auth.mode === "subscription" && input.auth.profileDir) homes.push(input.auth.profileDir);
							return adapter.startSession(input);
						},
					},
				});
				const ids = yield* withServices(
					dataDir,
					agents,
				)(
					Effect.gen(function* () {
						const s = yield* SessionService;
						const workspace = yield* addWorkspace(tempDir);
						const a = yield* s.registry.add({ agent: "codex", displayName: "A", expectedRevision: 0 });
						const b = yield* s.registry.add({ agent: "codex", displayName: "B", expectedRevision: a.revision });
						const ids = b.instances.filter((p) => ["A", "B"].includes(p.displayName)).map((p) => p.id);
						const input = { workspaceId: workspace.id, agent: "codex" as const, model: "replay", effort: "high" };
						for (const invalid of [{ model: "missing" }, { effort: "unsupported" }, { agent: "claude" as const }]) {
							const error = yield* Effect.flip(s.create({ ...input, providerInstanceId: ids[0] ?? "", ...invalid }));
							expect(error._tag).toBe("AgentUnavailableError");
						}
						expect(yield* s.list(workspace.id)).toHaveLength(0);
						yield* Effect.forEach(
							ids,
							(id) =>
								Effect.gen(function* () {
									const session = yield* s.create({ ...input, providerInstanceId: id });
									expect(session.providerInstanceId).toBe(id);
									yield* s.sendMessage(session.id, "read", [], false);
									yield* waitForStatus(session.id, "awaitingApproval");
								}),
							{ concurrency: "unbounded" },
						);
						expect(new Set(homes).size).toBe(2);
						const fs = yield* FileSystem.FileSystem;
						for (const home of homes) expect((yield* fs.stat(home)).mode & 0o777).toBe(0o700);
						yield* s.registry.observe(ids[0] ?? "", 0, "initial");
						expect(yield* s.registry.observe(ids[0] ?? "", 0, "changed")).toBe(false);
						return ids;
					}),
				);
				yield* withServices(
					dataDir,
					agents,
				)(
					Effect.gen(function* () {
						const s = yield* SessionService;
						const v = yield* s.registry.list({ version: 2, projectId: null });
						expect(ids.map((id) => v.instances.find((p) => p.id === id)?.authEpoch)).toEqual([1, 0]);
					}),
				);
			}),
		);
	});

	test("revoking a provider fences a queued turn and persists across restart", async () => {
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const dataDir = join(tempDir, "data");
				const projectId = yield* withServices(dataDir)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspace = yield* addWorkspace(tempDir);
						yield* sessions.registry.rotate("codex", "subscription");
						const stale = yield* Effect.flip(
							sessions.create(
								{ workspaceId: workspace.id, agent: "codex", model: "replay", effort: null },
								undefined,
								"subscription",
								undefined,
								0,
							),
						);
						expect(stale._tag).toBe("AgentUnavailableError");
						const session = yield* sessions.create({
							workspaceId: workspace.id,
							agent: "codex",
							model: "replay",
							effort: null,
						});
						yield* sessions.sendMessage(session.id, "first", [], false);
						yield* waitForStatus(session.id, "awaitingApproval");
						yield* sessions.sendMessage(session.id, "queued", [], false);
						const scope = { version: 2, projectId: workspace.projectId };
						const registry = yield* sessions.registry.list(scope);
						yield* sessions.registry.configure({
							...scope,
							expectedRevision: registry.revision,
							instanceId: "codex:subscription",
							change: { kind: "availability", rule: "disable" },
						});
						yield* sessions.respondToApproval(session.id, "0", "allowOnce");
						yield* waitForStatus(session.id, "failed");
						const last = (yield* storedEvents(session.id)).at(-1);
						expect(last?.payload).toMatchObject({
							type: "turn.completed",
							result: { status: "failed", message: "Provider unavailable or disabled before dispatch." },
						});
						return workspace.projectId;
					}),
				);
				yield* withServices(dataDir)(
					Effect.gen(function* () {
						const { registry } = yield* SessionService;
						const view = yield* registry.list({ version: 2, projectId });
						expect(view.instances.find((p) => p.id === "codex:subscription")?.enabled).toBe(false);
						expect(view.instances.find((p) => p.id === "claude:subscription")?.enabled).toBe(true);
					}),
				);
			}),
		);
	});

	test("lists agents with availability, capabilities and models", async () => {
		const [before, after] = await runServiceTest(() =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				yield* sessions.setAuthMode("claude", "apiKey");
				const before = yield* sessions.listAgents;
				yield* sessions.setApiKey("claude", Redacted.make("sk-ant-test"));
				return [before, yield* sessions.listAgents] as const;
			}),
		);
		expect(before.map((agent) => [agent.kind, agent.availability])).toEqual([
			["claude", { status: "needsApiKey" }],
			["codex", { status: "ready", account: null }],
		]);
		expect(after[0]?.availability).toEqual({ status: "ready", account: null });
		expect(after[1]).toMatchObject({ defaultModel: "replay", models: [{ id: "replay", label: "Replay" }] });
	});

	test("reports a missing CLI even when an API key is stored", async () => {
		const claude: AgentAdapter = {
			...makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
			checkAuth: () => Effect.fail(new AgentNotInstalledError({ executable: "claude" })),
		};
		const agents = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude, codex: makeReplayAdapter(commandWithApproval) }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.setApiKey("claude", Redacted.make("sk-ant-test"));
					return yield* sessions.listAgents;
				}),
			),
		);
		expect(agents[0]?.availability).toEqual({ status: "notInstalled" });
	});

	test("only a launch in key mode reads the keychain and a denial never falls back to subscription", async () => {
		let reads = 0;
		const brokenKeychain = Layer.succeed(
			CredentialStore,
			CredentialStore.of({
				get: () =>
					Effect.suspend(() => {
						reads++;
						return Effect.fail(new CredentialStoreError({ cause: "locked" }));
					}),
				set: () => Effect.void,
				remove: () => Effect.void,
			}),
		);
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				Layer.merge(testAgentServices(), brokenKeychain),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.listAgents;
					yield* sessions.setAuthMode("codex", "subscription");
					yield* sessions.setAuthMode("claude", "apiKey");
					const session = yield* addSession(tempDir, "claude");
					yield* sessions.listAgents;
					expect(reads).toBe(0);
					const error = yield* Effect.flip(sessions.sendMessage(session.id, "hi", [], false));
					expect(error).toMatchObject({ _tag: "AgentUnavailableError", availability: { status: "unknown" } });
					expect((yield* sessions.listAgents)[0]).toMatchObject({
						authMode: "apiKey",
						availability: { status: "unknown" },
					});
					expect(reads).toBe(1);
				}),
			),
		);
	});

	test("saved key metadata survives restart and an explicit subscription never reads that key", async () => {
		await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const data = join(tempDir, "data");
				yield* withServices(data)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						yield* sessions.setAuthMode("codex", "apiKey");
						yield* sessions.setApiKey("codex", Redacted.make("saved"));
					}),
				);
				let reads = 0;
				const keychain = Layer.succeed(
					CredentialStore,
					CredentialStore.of({
						get: () =>
							Effect.sync(() => {
								reads++;
								return Option.none();
							}),
						set: () => Effect.void,
						remove: () => Effect.void,
					}),
				);
				yield* withServices(
					data,
					Layer.merge(testAgentServices(), keychain),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						expect((yield* sessions.listAgents)[1]).toMatchObject({
							authMode: "apiKey",
							availability: { status: "ready" },
						});
						yield* sessions.setAuthMode("codex", "subscription");
						const session = yield* addSession(tempDir);
						yield* sessions.sendMessage(session.id, "hi", [], false);
						yield* waitForStatus(session.id, "awaitingApproval");
						expect(reads).toBe(0);
					}),
				);
			}),
		);
	});

	test("legacy sessions keep API key mode without an explicit setting or key metadata", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const database = yield* LocalDatabase;
				const session = yield* addSession(tempDir);
				yield* database.query((db) =>
					db
						.update(agentSession)
						.set({ authMode: "apiKey", providerInstanceId: null, providerAuthEpoch: null })
						.where(eq(agentSession.id, session.id)),
				);
				expect((yield* sessions.listAgents)[1]?.authMode).toBe("apiKey");
				const missing = yield* Effect.flip(sessions.sendMessage(session.id, "hi", [], false));
				expect(missing).toMatchObject({ availability: { status: "needsApiKey" } });
				yield* sessions.setAuthMode("codex", "subscription");
				expect((yield* sessions.listAgents)[1]?.authMode).toBe("subscription");
			}),
		);
	});

	test("changing the model of a chat from before provider accounts keeps its native session", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				const session = yield* addSession(tempDir);
				yield* (yield* LocalDatabase).query((db) =>
					db
						.update(agentSession)
						.set({ nativeSessionId: "native", providerInstanceId: null, providerAuthEpoch: null })
						.where(eq(agentSession.id, session.id)),
				);
				expect((yield* sessions.list(session.workspaceId))[0]?.providerInstanceId).toBe("codex:subscription");
				yield* sessions.updateSettings(
					session.id,
					{ model: "replay", effort: "high", mode: session.mode },
					"codex",
					"codex",
					"codex:subscription",
				);
				const [row] = yield* (yield* LocalDatabase).query((db) =>
					db.select().from(agentSession).where(eq(agentSession.id, session.id)),
				);
				expect(row).toMatchObject({ nativeSessionId: "native", effort: "high" });
			}),
		);
	});

	test("API key chats do not need a CLI sign-in to start or change model", async () => {
		const codex: AgentAdapter = {
			...makeReplayAdapter(commandWithApproval),
			listModels: (auth) =>
				auth.mode === "apiKey"
					? makeReplayAdapter(commandWithApproval).listModels(auth)
					: Effect.fail(new AgentProtocolError({ message: "Not signed in", cause: null })),
		};
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ codex, claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }) }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.setApiKey("codex", Redacted.make("test-key"));
					const workspace = yield* addWorkspace(tempDir);
					const session = yield* sessions.create({
						workspaceId: workspace.id,
						agent: "codex",
						model: "replay",
						effort: null,
						providerInstanceId: "codex:apiKey",
					});
					yield* sessions.updateSettings(session.id, { model: "replay", effort: "high", mode: session.mode });
					yield* sessions.sendMessage(session.id, "hi", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
				}),
			),
		);
	});

	test("a hung CLI probe cannot keep the provider update lock", async () => {
		await runInTempDir((dir) => {
			const executable = join(dir, "codex");
			return withServices(join(dir, "data"))(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					yield* fs.writeFileString(executable, '#!/bin/sh\necho $$ > "$0.pid"\ntrap "" TERM\nexec sleep 60\n');
					yield* fs.chmod(executable, 0o700);
					const sessions = yield* SessionService;
					const update = sessions.providerCli({ agent: "codex", updateFrom: "1.0.0" });
					expect((yield* update).state).toBe("failed");
					const pid = Number(yield* fs.readFileString(`${executable}.pid`));
					expect(pid).toBeGreaterThan(1);
					expect(() => process.kill(pid, 0)).toThrow();
					yield* fs.writeFileString(executable, "#!/bin/sh\nexit 1\n");
					expect((yield* sessions.providerCli({ agent: "codex", updateFrom: null })).state).toBe("unknown");
				}),
			).pipe(
				Effect.provideService(CodexAdapterConfig, { executable }),
				Effect.provideService(AgentProbeSettings, { timeout: Duration.seconds(2) }),
			);
		});
	}, 8000);

	test("an agent that never answers its probe is reported, not waited on", async () => {
		const claude: AgentAdapter = {
			...makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
			checkAuth: () => Effect.never,
		};
		const agents = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude, codex: makeReplayAdapter(commandWithApproval) }),
			)(
				Effect.flatMap(SessionService, (sessions) => sessions.listAgents).pipe(
					Effect.provideService(AgentProbeSettings, { timeout: Duration.millis(50) }),
				),
			),
		);
		expect(agents.map((agent) => [agent.kind, agent.availability.status])).toEqual([
			["claude", "unknown"],
			["codex", "ready"],
		]);
	});

	test("asks each agent for its models once per daemon run", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		let calls = 0;
		const codex: AgentAdapter = {
			...replay,
			listModels: (auth) =>
				Effect.andThen(
					Effect.sync(() => calls++),
					replay.listModels(auth),
				),
		};
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(Effect.flatMap(SessionService, (sessions) => Effect.repeat(sessions.listAgents, { times: 2 }))),
		);
		expect(calls).toBe(1);
	});

	test("subscription authentication failures do not mask API key availability", async () => {
		const denied = () => Effect.fail(new AgentAuthError({ agent: "codex", cause: "not signed in" }));
		const codex: AgentAdapter = { ...makeReplayAdapter(commandWithApproval), checkAuth: denied, listModels: denied };
		await runInTempDir((dir) =>
			withServices(
				join(dir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const availability = Effect.map(
						sessions.listAgents,
						(rows) => rows.find((row) => row.kind === "codex")?.availability.status,
					);
					yield* sessions.setAuthMode("codex", "apiKey");
					expect(yield* availability).toBe("needsApiKey");
					yield* sessions.setApiKey("codex", Redacted.make("example"));
					expect(yield* availability).toBe("ready");
					yield* sessions.setAuthMode("codex", "subscription");
					expect(yield* availability).toBe("loggedOut");
				}),
			),
		);
	});
	test("discovery never injects an API key into CLI probes", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		const seen: Array<[string, string]> = [];
		const record = (probe: string, auth: AgentAuth) =>
			Effect.sync(() => seen.push([probe, auth.mode === "apiKey" ? Redacted.value(auth.apiKey) : auth.mode]));
		const codex: AgentAdapter = {
			...replay,
			checkAuth: (auth) => Effect.andThen(record("checkAuth", auth), replay.checkAuth(auth)),
			listModels: (auth) => Effect.andThen(record("listModels", auth), replay.listModels(auth)),
		};
		await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.listAgents;
					yield* sessions.setAuthMode("codex", "apiKey");
					yield* sessions.listAgents;
					yield* sessions.setApiKey("codex", Redacted.make("sk-test"));
					yield* sessions.listAgents;
				}),
			),
		);
		expect(seen).toEqual([
			["checkAuth", "subscription"],
			["listModels", "subscription"],
			// API key mode without a stored key probes with none, so it only finds a missing or broken CLI.
			["checkAuth", "subscription"],
			["listModels", "subscription"],
			["checkAuth", "subscription"],
			["listModels", "subscription"],
		]);
	});

	test("a finished Codex sign-in reaches watchers and fetches the models again", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		let calls = 0;
		const logins = Effect.runSync(Queue.unbounded<{ success: boolean; error: string | null }>());
		const codex = {
			...replay,
			listModels: (auth: AgentAuth) =>
				Effect.andThen(
					Effect.sync(() => calls++),
					replay.listModels(auth),
				),
			loginResults: Stream.fromQueue(logins),
		};
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.listAgents;
					const watched = yield* sessions.watchLogins.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
					yield* Effect.sleep("20 millis");
					yield* Queue.offer(logins, { success: false, error: "The sign-in was cancelled." });
					yield* Queue.offer(logins, { success: true, error: null });
					const results = yield* Fiber.join(watched);
					yield* sessions.listAgents;
					return { results, calls };
				}),
			),
		);
		expect(result.results).toEqual([
			{ agent: "codex", success: false },
			{ agent: "codex", success: true },
		]);
		expect(result.calls).toBe(2);
	});

	test("asks for an agent's models again after its sign-in changes", async () => {
		const replay = makeReplayAdapter(commandWithApproval);
		let calls = 0;
		const codex: AgentAdapter = {
			...replay,
			listModels: (auth) =>
				Effect.andThen(
					Effect.sync(() => calls++),
					replay.listModels(auth),
				),
		};
		const counts = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }), codex }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const countAfter = <E>(change: Effect.Effect<void, E>) =>
						Effect.gen(function* () {
							yield* change;
							yield* sessions.listAgents;
							return calls;
						});
					return [
						yield* countAfter(Effect.void),
						yield* countAfter(sessions.setApiKey("codex", Redacted.make("sk-test"))),
						yield* countAfter(sessions.setAuthMode("codex", "apiKey")),
						yield* countAfter(sessions.removeApiKey("codex")),
						// Another agent's key leaves this agent's models alone.
						yield* countAfter(sessions.setApiKey("claude", Redacted.make("sk-ant-test"))),
					];
				}),
			),
		);
		expect(counts).toEqual([1, 2, 3, 4, 4]);
	});

	test("lets both agents switch between their sign-in modes and start their own sign-in", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const sessions = yield* SessionService;
				yield* sessions.setAuthMode("claude", "subscription");
				const claudeLogin = yield* sessions.startLogin("claude");
				const login = yield* sessions.startLogin("codex");
				const codeRefused = yield* Effect.flip(sessions.submitLoginCode("codex", "code"));
				yield* sessions.submitLoginCode("claude", "code");
				yield* sessions.setAuthMode("codex", "apiKey");
				const [claude, codex] = yield* sessions.listAgents;
				const session = yield* addSession(tempDir);
				const needsKey = yield* Effect.flip(sessions.sendMessage(session.id, "hi", [], false));
				return { claudeLogin, login, codeRefused, claude, codex, session, needsKey };
			}),
		);
		expect(result.claudeLogin.authUrl).toBe(TEST_CLAUDE_LOGIN_URL);
		expect(result.login.authUrl).toBe(TEST_LOGIN_URL);
		expect(result.codeRefused._tag).toBe("LoginNotPendingError");
		expect(result.claude).toMatchObject({ authModes: ["apiKey", "subscription"], authMode: "subscription" });
		expect(result.codex).toMatchObject({
			authModes: ["apiKey", "subscription"],
			authMode: "apiKey",
			availability: { status: "needsApiKey" },
		});
		expect(result.session.authMode).toBe("apiKey");
		expect(result.needsKey).toMatchObject({ _tag: "AgentUnavailableError", availability: { status: "needsApiKey" } });
	});

	test("reports how a Claude sign-in ended and fetches Claude's models again", async () => {
		const logins = await Effect.runPromise(Queue.unbounded<{ readonly success: boolean }>());
		const claude = {
			...makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
			startLogin: () => Effect.succeed(TEST_CLAUDE_LOGIN_URL),
			submitLoginCode: () => Effect.void,
			loginResults: Stream.fromQueue(logins),
		};
		const results = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude, codex: makeReplayAdapter(commandWithApproval) }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const watched = yield* sessions.watchLogins.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
					yield* Effect.sleep("20 millis");
					yield* Queue.offer(logins, { success: true });
					return yield* Fiber.join(watched);
				}),
			),
		);
		expect(results).toEqual([{ agent: "claude", success: true }]);
	});

	test("the API key never reaches the database or the logs", async () => {
		const apiKey = "sk-ant-never-store-me-4f2a";
		const logs: Array<string> = [];
		const capture = Logger.make((options) => {
			logs.push(String(Logger.formatLogFmt.log(options)));
		});
		const claude = spyOn(makeReplayAdapter({ ...commandWithApproval, kind: "claude" }));
		const result = await runInTempDir((tempDir) =>
			withServices(
				join(tempDir, "data"),
				testAgentServices({ claude: claude.spy, codex: makeReplayAdapter(commandWithApproval) }),
			)(
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					yield* sessions.setApiKey("claude", Redacted.make(apiKey));
					const session = yield* addSession(tempDir, "claude");
					yield* sessions.sendMessage(session.id, "run the tests", [], false);
					yield* waitForStatus(session.id, "awaitingApproval");
					yield* sessions.respondToApproval(session.id, "0", "allowOnce");
					yield* waitForStatus(session.id, "idle");
					yield* Effect.logInfo("Session input", claude.inputs[0]);
					const fs = yield* FileSystem.FileSystem;
					const files = yield* Effect.forEach(["", "-wal"], (suffix) =>
						fs
							.readFileString(join(tempDir, "data", `${DATABASE_FILE_NAME}${suffix}`))
							.pipe(Effect.orElseSucceed(() => "")),
					);
					return { database: files.join(""), authMode: (yield* sessions.list(session.workspaceId))[0]?.authMode };
				}),
			).pipe(Effect.provide(Logger.layer([capture]))),
		);
		const auth = claude.inputs[0]?.auth;
		expect(auth?.mode === "apiKey" && Redacted.value(auth.apiKey)).toBe(apiKey);
		expect(result.authMode).toBe("apiKey");
		expect(logs.length).toBeGreaterThan(0);
		expect(logs.join("\n")).not.toContain(apiKey);
		expect(result.database.length).toBeGreaterThan(0);
		expect(result.database).not.toContain(apiKey);
	});

	// The real adapters with fake CLIs, whose accounts live in temporary folders. Only Claude's SDK is replayed.
	describe("accounts of the real adapters", () => {
		const agents = ["claude", "codex"] as const;
		const withAccounts = <A, E>(
			program: (context: {
				readonly tempDir: string;
				// Where an account's CLI keeps its login.
				readonly home: (agent: AgentKind, id?: string) => string;
				readonly claudeInputs: Array<StartSessionInput>;
				readonly claudeClosed: () => number;
			}) => Effect.Effect<A, E, Services>,
			timeout = Duration.seconds(5),
		) =>
			runInTempDir((tempDir) => {
				const dataDir = join(tempDir, "data");
				const home = (agent: AgentKind, id?: string) =>
					id ? join(dataDir, "provider-profiles", id.split(":").at(-1) ?? "") : join(tempDir, agent);
				const replay = spyOn(makeReplayAdapter({ ...commandWithApproval, kind: "claude" }));
				let closed = 0;
				const claude = Layer.effect(
					ClaudeAdapter,
					Effect.map(ClaudeAdapter, (real) => ({
						...real,
						listModels: replay.spy.listModels,
						startSession: (input: StartSessionInput) =>
							Effect.addFinalizer(() => Effect.sync(() => closed++)).pipe(
								Effect.andThen(replay.spy.startSession(input)),
							),
					})),
				).pipe(
					Layer.provide(ClaudeAdapter.layer),
					Layer.provide(ClaudeQuery.layer),
					Layer.provide(testProcessRegistry),
				);
				const real = Layer.mergeAll(claude, CodexAdapter.layer, memoryCredentialStore).pipe(
					Layer.provide(BunServices.layer),
				);
				const fixtures = join(import.meta.dir, "..", "agents");
				const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
				return Effect.acquireUseRelease(
					Effect.sync(() => {
						for (const agent of agents) mkdirSync(home(agent));
						process.env.CLAUDE_CONFIG_DIR = home("claude");
						process.env.CODEX_HOME = home("codex");
					}),
					() =>
						withServices(
							dataDir,
							real,
						)(program({ tempDir, home, claudeInputs: replay.inputs, claudeClosed: () => closed })),
					() =>
						Effect.sync(() => {
							for (const [name, value] of Object.entries(before)) {
								if (value === undefined) delete process.env[name];
								else process.env[name] = value;
							}
						}),
				).pipe(
					Effect.provideService(ClaudeAdapterConfig, { executable: join(fixtures, "claude/fixtures/fakeClaude.ts") }),
					Effect.provideService(CodexAdapterConfig, { executable: join(fixtures, "codex/fixtures/fakeCodex.ts") }),
					Effect.provideService(AgentProbeSettings, { timeout }),
				);
			});

		const addAccount = Effect.fn("addAccount")(function* (agent: AgentKind, displayName: string) {
			const { registry } = yield* SessionService;
			const { revision } = yield* registry.list({ version: 2, projectId: null });
			const { instances } = yield* registry.add({ agent, displayName, expectedRevision: revision });
			return instances.find((p) => p.displayName === displayName)?.id ?? "";
		});
		const epochs = Effect.gen(function* () {
			const { registry } = yield* SessionService;
			const { instances } = yield* registry.list({ version: 2, projectId: null });
			return new Map(instances.map((p) => [p.id, p.authEpoch]));
		});
		const availabilityOf = Effect.fn("availabilityOf")(function* (agent: AgentKind, id?: string) {
			const sessions = yield* SessionService;
			const infos = yield* sessions.profileAgents(yield* sessions.registry.list({ version: 2, projectId: null }));
			return infos.find((info) => info.kind === agent && info.providerInstanceId === id);
		});
		// A chat whose turn waits for an approval, so its account is in use.
		const runningChat = Effect.fn("runningChat")(function* (workspaceId: string, agent: AgentKind, id?: string) {
			const sessions = yield* SessionService;
			const session = yield* sessions.create({
				workspaceId,
				agent,
				model: agent === "claude" ? "replay" : "gpt-first",
				effort: null,
				...(id ? { providerInstanceId: id } : {}),
			});
			yield* sessions.sendMessage(session.id, "approve", [], false);
			yield* waitForStatus(session.id, "awaitingApproval");
			return session;
		});
		const nextLogin = Effect.gen(function* () {
			const sessions = yield* SessionService;
			const watched = yield* sessions.watchLogins.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
			yield* Effect.sleep("20 millis");
			return Fiber.join(watched).pipe(Effect.timeout("5 seconds"));
		});

		test.each(agents)(
			"signing out of one %s account leaves the others and the API key",
			async (agent) => {
				await withAccounts(({ home }) =>
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						yield* sessions.setApiKey(agent, Redacted.make("sk-stored"));
						yield* sessions.setAuthMode(agent, "subscription");
						const left = yield* addAccount(agent, "Left");
						const kept = yield* addAccount(agent, "Kept");
						const before = yield* epochs;
						const login = yield* nextLogin;
						yield* sessions.signOut(agent, left);
						expect(yield* login).toEqual([{ agent, action: "signOut", success: true }]);

						const after = yield* epochs;
						expect([...after].filter(([id, epoch]) => epoch !== before.get(id))).toEqual([[left, 1]]);
						expect((yield* availabilityOf(agent, left))?.availability.status).toBe("loggedOut");
						expect((yield* availabilityOf(agent, kept))?.availability.status).toBe("ready");
						expect((yield* availabilityOf(agent))?.availability.status).toBe("ready");
						expect(existsSync(join(home(agent, left), "logouts"))).toBe(true);
						expect(existsSync(join(home(agent, kept), "logouts"))).toBe(false);
						expect(existsSync(join(home(agent), "logouts"))).toBe(false);
						expect(Option.isSome(yield* Effect.flatMap(CredentialStore, (store) => store.get(agent)))).toBe(true);

						// The CLI's own login signs out the same way, and only it.
						yield* sessions.signOut(agent);
						expect((yield* availabilityOf(agent))?.availability.status).toBe("loggedOut");
						expect((yield* availabilityOf(agent, kept))?.availability.status).toBe("ready");
					}),
				);
			},
			20_000,
		);

		test.each(agents)(
			"a running %s turn refuses its account's sign-out until told to stop",
			async (agent) => {
				await withAccounts(({ tempDir, home, claudeInputs }) =>
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspace = yield* addWorkspace(tempDir);
						const other = yield* addAccount(agent, "Other");
						const session = yield* runningChat(workspace.id, agent);
						expect(yield* Effect.flip(sessions.signOut(agent))).toMatchObject({
							_tag: "AccountInUseError",
							agent,
							providerInstanceId: `${agent}:subscription`,
							running: 1,
						});
						expect(existsSync(join(home(agent), "logouts"))).toBe(false);
						expect(yield* statusOf(session.id)).toBe("awaitingApproval");

						// Another account's turn is not in the way, and is not stopped.
						yield* sessions.signOut(agent, other);
						expect(yield* statusOf(session.id)).toBe("awaitingApproval");

						yield* sessions.signOut(agent, undefined, true);
						expect(yield* statusOf(session.id)).toBe("interrupted");
						expect((yield* epochs).get(`${agent}:subscription`)).toBe(1);
						// The chat and its history stay, but it no longer runs on the account it was bound to.
						expect(yield* sessions.list(workspace.id)).toHaveLength(1);
						const events = yield* storedEvents(session.id);
						expect(events.map((row) => row.type)).toContain("user.message");
						expect(yield* Effect.flip(sessions.sendMessage(session.id, "again", [], false))).toMatchObject({
							availability: { status: "loggedOut" },
						});

						// After the next sign-in it goes on with the agent's own conversation.
						rmSync(join(home(agent), agent === "claude" ? "signed-out" : "logouts"));
						yield* sessions.registry.rotate(agent, "subscription");
						yield* sessions.sendMessage(session.id, "approve", [], false);
						yield* waitForStatus(session.id, "awaitingApproval");
						if (agent === "claude") {
							expect(claudeInputs.map((input) => input.resumeId)).toEqual([undefined, "thread-replay"]);
						}

						// A chat that works keeps its sign-in until the turn ends, and then its agent is replaced.
						yield* sessions.registry.rotate(agent, "subscription");
						expect(yield* Effect.flip(sessions.sendMessage(session.id, "more", [], false))).toMatchObject({
							availability: { message: expect.stringContaining("The sign-in changed while this chat works") },
						});
						const asked = (yield* storedEvents(session.id)).filter((row) => row.type === "approval.requested").at(-1);
						const { requestId } = (asked ?? { payload: {} }).payload as { requestId: string };
						yield* sessions.respondToApproval(session.id, requestId, "allowOnce");
						yield* waitForStatus(session.id, "idle");
						yield* sessions.sendMessage(session.id, "approve", [], false);
						yield* waitForStatus(session.id, "awaitingApproval");
						if (agent === "claude") expect(claudeInputs).toHaveLength(3);
					}),
				);
			},
			20_000,
		);

		test("signing out closes the account's idle agents and no others", async () => {
			await withAccounts(({ tempDir, claudeClosed }) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const workspace = yield* addWorkspace(tempDir);
					const other = yield* addAccount("claude", "Other");
					for (const id of [undefined, other]) {
						const session = yield* runningChat(workspace.id, "claude", id);
						yield* sessions.respondToApproval(session.id, "0", "allowOnce");
						yield* waitForStatus(session.id, "idle");
					}
					expect(claudeClosed()).toBe(0);
					yield* sessions.signOut("claude");
					expect(claudeClosed()).toBe(1);
				}),
			);
		}, 20_000);

		test.each(agents)(
			"a failed %s sign-out is reported, and what it left is read again",
			async (agent) => {
				const logs: Array<string> = [];
				const capture = Logger.make((options) => {
					logs.push(String(Logger.formatLogFmt.log(options)));
				});
				await withAccounts(({ home }) =>
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						writeFileSync(join(home(agent), "logout-fails"), "");
						const login = yield* nextLogin;
						const error = yield* Effect.flip(sessions.signOut(agent).pipe(orInternalError("sign out")));
						expect(error._tag).toBe("DaemonInternalError");
						expect(yield* login).toEqual([{ agent, action: "signOut", success: false }]);
						expect((yield* epochs).get(`${agent}:subscription`)).toBe(0);
						expect((yield* availabilityOf(agent))?.availability.status).toBe("ready");

						// It fails again, but the login is gone, so chats bound to it must not go on.
						writeFileSync(join(home(agent), agent === "claude" ? "signed-out" : "logouts"), "");
						yield* Effect.flip(sessions.signOut(agent));
						expect((yield* epochs).get(`${agent}:subscription`)).toBe(1);
					}).pipe(Effect.provide(Logger.layer([capture]))),
				);
				expect(logs.join("\n")).toContain("Could not sign out");
				expect(logs.join("\n")).not.toContain("dev@example.com");
			},
			20_000,
		);

		test("a sign-out nobody can confirm is not reported as done, and keeps Codex's text out of the logs", async () => {
			const logs: Array<string> = [];
			const capture = Logger.make((options) => {
				logs.push(String(Logger.formatLogFmt.log(options)));
			});
			await withAccounts(({ home }) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					writeFileSync(join(home("claude"), "status-fails"), "");
					const login = yield* nextLogin;
					expect(yield* Effect.flip(sessions.signOut("claude"))).toMatchObject({
						message: "Could not check that the account is signed out.",
					});
					expect(yield* login).toEqual([{ agent: "claude", action: "signOut", success: false }]);
					// The login may be gone, so its chats must not go on.
					expect((yield* epochs).get("claude:subscription")).toBe(1);

					writeFileSync(join(home("codex"), "read-fails"), "");
					yield* Effect.flip(sessions.signOut("codex").pipe(orInternalError("sign out")));
				}).pipe(Effect.provide(Logger.layer([capture]))),
			);
			expect(logs.join("\n")).toContain("Could not sign out");
			expect(logs.join("\n")).not.toContain("dev@example.com");
		}, 20_000);

		test("a sign-out that hangs refuses new turns, then is stopped and reported", async () => {
			await withAccounts(
				({ home, tempDir }) =>
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const workspace = yield* addWorkspace(tempDir);
						const session = yield* sessions.create({
							workspaceId: workspace.id,
							agent: "claude",
							model: "replay",
							effort: null,
						});
						writeFileSync(join(home("claude"), "logout-hangs"), "");
						const left = yield* Effect.flip(sessions.signOut("claude")).pipe(Effect.forkChild);
						yield* Effect.sleep("200 millis");
						expect(yield* Effect.flip(sessions.sendMessage(session.id, "approve", [], false))).toMatchObject({
							availability: { message: "This account is signing out." },
						});
						expect(yield* Fiber.join(left)).toMatchObject({
							_tag: "AgentProcessError",
							message: "The sign-out timed out.",
						});
						const pid = Number(readFileSync(join(home("claude"), "logouts"), "utf8"));
						expect(pid).toBeGreaterThan(1);
						expect(() => process.kill(pid, 0)).toThrow();
					}),
				Duration.seconds(1),
			);
		}, 20_000);

		test("a sign-out finishes after the client that asked for it is gone", async () => {
			await withAccounts(() =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const login = yield* nextLogin;
					const asked = yield* sessions.signOut("codex").pipe(Effect.forkChild);
					yield* Effect.sleep("20 millis");
					yield* Fiber.interrupt(asked);
					expect(yield* login).toEqual([{ agent: "codex", action: "signOut", success: true }]);
					expect((yield* epochs).get("codex:subscription")).toBe(1);
				}),
			);
		});

		test("signing out cancels only its own account's waiting sign-in", async () => {
			await withAccounts(({ home }) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const other = yield* addAccount("codex", "Other");
					writeFileSync(join(home("codex"), "login-waits"), "");
					yield* sessions.startLogin("codex");
					const pid = Number(readFileSync(join(home("codex"), "login-pid"), "utf8"));
					yield* sessions.signOut("codex", other);
					expect(() => process.kill(pid, 0)).not.toThrow();
					yield* sessions.signOut("codex");
					expect(() => process.kill(pid, 0)).toThrow();
				}),
			);
		}, 20_000);

		test("signing out never deletes an API key the user gave Codex", async () => {
			await withAccounts(({ home }) =>
				Effect.gen(function* () {
					writeFileSync(join(home("codex"), "own-api-key"), "");
					yield* Effect.flatMap(SessionService, (sessions) => sessions.signOut("codex"));
					expect(existsSync(join(home("codex"), "logouts"))).toBe(false);
				}),
			);
		});

		test("refuses a method or an account the agent does not have", async () => {
			await withAccounts(() =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					expect(yield* Effect.flip(sessions.startLogin("codex", undefined, "console"))).toMatchObject({
						_tag: "LoginMethodNotSupportedError",
						agent: "codex",
						method: "console",
					});
					const claude = yield* addAccount("claude", "Claude");
					for (const id of ["codex:apiKey", claude, "codex:subscription:missing"]) {
						expect((yield* Effect.flip(sessions.signOut("codex", id)))._tag).toBe("AuthModeNotAllowedError");
					}
				}),
			);
		});

		test("a Console sign-in is ready and pays per use, without plan usage", async () => {
			await withAccounts(({ tempDir, claudeInputs }) =>
				Effect.gen(function* () {
					const sessions = yield* SessionService;
					const id = yield* addAccount("claude", "Console");
					const login = yield* nextLogin;
					yield* sessions.startLogin("claude", id, "console");
					yield* sessions.submitLoginCode("claude", "good-code", id);
					expect(yield* login).toEqual([{ agent: "claude", success: true }]);
					const limits = yield* UsageLimits;
					yield* limits.record(`${id}@1`, {
						window: "5 hours",
						usedPercent: 100,
						resetsAt: "2100-01-01T00:00:00.000Z",
						status: "rejected",
					});
					const info = yield* availabilityOf("claude", id);
					expect(info?.availability).toEqual({ status: "ready", account: "dev@example.com", payPerUse: true });
					expect(info?.usageWindows).toBeUndefined();
					const workspace = yield* addWorkspace(tempDir);
					yield* runningChat(workspace.id, "claude", id);
					expect(claudeInputs[0]?.auth).toMatchObject({ mode: "subscription", payPerUse: true });
					yield* sessions.signOut("claude", id, true);
					expect((yield* availabilityOf("claude", id))?.availability.status).toBe("loggedOut");
				}),
			);
		}, 20_000);
	});
});
