import {
	ConfigProvider,
	Effect,
	Exit,
	Fiber,
	FileSystem,
	Layer,
	Logger,
	Metric,
	Option,
	Redacted,
	Stream,
	Tracer,
} from "effect";
import { LOG_DIRECTORY_NAME, LOG_FILE_NAME, Observability, TRACE_FILE_NAME } from "../observability/Observability.ts";
import { TEST_ORIGIN, TEST_TOKEN, testDaemonConfig } from "../testing/testDaemonConfig.ts";
import { commandWithApproval, testAgentServices } from "../testing/testAgentServices.ts";
import { makeReplayAdapter, type Recording } from "../agents/replay/ReplayAdapter.ts";
import { SLOW_TO_STOP, waitForFile } from "../testing/processTesting.ts";
import { testProcessRegistry } from "../testing/testProcessRegistry.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import packageJson from "../../package.json" with { type: "json" };
import { AgentProtocolError } from "../agents/AgentAdapter.ts";
import { DaemonClient } from "@repo/contracts/DaemonClient";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { DaemonServer } from "./DaemonServer.ts";
import { runGit } from "../git/runGit.ts";
import { HttpServer } from "effect/http";
import { join } from "node:path";

const runWithDaemon = <A, E>(
	program: (baseUrl: string, tempDir: string) => Effect.Effect<A, E, BunServices.BunServices>,
	loggers: ReadonlyArray<Logger.Logger<unknown, void>> = [],
	agents = testAgentServices(),
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const tempDir = yield* fs.makeTempDirectoryScoped();
		return yield* Effect.gen(function* () {
			const { address } = yield* HttpServer.HttpServer;
			return yield* program(HttpServer.formatAddress(address), tempDir);
		}).pipe(
			Effect.provide(
				DaemonServer.pipe(Layer.provide([testDaemonConfig(join(tempDir, "data")), agents, testProcessRegistry])),
			),
			Effect.provide(Logger.layer(loggers, { mergeWithExisting: true })),
		);
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

const withClient = (baseUrl: string) =>
	Effect.provide(DaemonClient.layer(`${baseUrl.replace("http", "ws")}/rpc?token=${TEST_TOKEN}`));

const statusOf = (url: string, headers?: Record<string, string>) =>
	Effect.promise(() => fetch(url, { headers }).then((response) => response.status));

describe("DaemonServer", () => {
	test("rejects connections without the right token", async () => {
		const statuses = await runWithDaemon((baseUrl) =>
			Effect.all([statusOf(`${baseUrl}/rpc`), statusOf(`${baseUrl}/rpc?token=wrong`)]),
		);
		expect(statuses).toEqual([401, 401]);
	});

	test("refuses pages from other origins and requests for other hosts, even with the right token", async () => {
		const statuses = await runWithDaemon((baseUrl) => {
			const url = `${baseUrl}/rpc?token=${TEST_TOKEN}`;
			return Effect.all([
				statusOf(url, { Origin: "https://evil.example" }),
				statusOf(url, { Host: `evil.example:${new URL(baseUrl).port}` }),
				statusOf(url, { Origin: TEST_ORIGIN }),
			]);
		});
		expect(statuses.slice(0, 2)).toEqual([403, 403]);
		expect(statuses[2]).not.toBe(403);
	});

	test("logs the Origin or Host it refused", async () => {
		const logs: Array<string> = [];
		const capture = Logger.make((options) => {
			logs.push(String(Logger.formatLogFmt.log(options)));
		});
		await runWithDaemon(
			(baseUrl) => {
				const url = `${baseUrl}/rpc?token=${TEST_TOKEN}`;
				return Effect.all([
					statusOf(url, { Origin: "https://evil.example" }),
					statusOf(url, { Host: `evil.example:${new URL(baseUrl).port}` }),
				]);
			},
			[capture],
		);
		const warnings = logs.filter((line) => line.includes("level=WARN")).join("\n");
		expect(warnings).toContain("https://evil.example");
		expect(warnings).toContain("evil.example:");
	});

	test("answers health over a WebSocket with the right token", async () => {
		const health = await runWithDaemon((baseUrl) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				return yield* client.health();
			}).pipe(withClient(baseUrl)),
		);
		expect(health.version).toBe(packageJson.version);
	});

	test("negotiates local decisions and deduplicates concurrent writes across the RPC boundary", async () => {
		await runWithDaemon((baseUrl, tempDir) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				expect((yield* client.health()).orchestrationVersions).toContain(2);
				expect(yield* Effect.flip(client.orchestrationProtocol({ version: 3 }))).toMatchObject({
					code: "ProtocolMismatch",
				});
				const protocol = yield* client.orchestrationProtocol({ version: 2 });
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				const { id } = yield* client.addProject({ path });
				const scope = { version: 2, environment: protocol.environment, projectId: id };
				const input = { ...scope, expectedRevision: 0, requestId: "label1", label: "review" };
				expect(yield* Effect.flip(client.setProjectLabel({ ...input, version: 3 }))).toMatchObject({
					code: "ProtocolMismatch",
				});
				const responses = yield* Effect.all(
					Array.from({ length: 100 }, () => client.setProjectLabel(input)),
					{ concurrency: "unbounded" },
				);
				expect(new Set(responses.map((r) => r.commandId)).size).toBe(1);
				expect(new Set(responses.map((r) => r.effectId)).size).toBe(1);
				const applied = Effect.fn(function* (requestId: string) {
					while (true) {
						const result = yield* client.decisionReceipt({ ...scope, requestId });
						if (result.state !== "accepted") return result;
						yield* Effect.sleep("5 millis");
					}
				});
				const first = yield* applied("label1").pipe(Effect.timeout("2 seconds"));
				expect(first.state).toBe("applied");
				expect(yield* client.decisionProjection(scope)).toEqual({
					label: "review",
					revision: 1,
					watermark: first.cursor,
					pending: 0,
					uncertain: 0,
				});
				expect(yield* Effect.flip(client.setProjectLabel({ ...input, label: null }))).toMatchObject({
					code: "KeyConflict",
				});
				expect(yield* Effect.flip(client.setProjectLabel({ ...input, requestId: "other" }))).toMatchObject({
					code: "RevisionConflict",
				});
				yield* client.setProjectLabel({ ...input, requestId: "clear", label: null, expectedRevision: 1 });
				yield* applied("clear").pipe(Effect.timeout("2 seconds"));
				expect((yield* client.decisionProjection(scope)).label).toBeNull();
			}).pipe(withClient(baseUrl)),
		);
	});

	test("lists accounts on the first read after the CLI signed in to another account", async () => {
		let account = "alice";
		const codex = {
			...makeReplayAdapter(commandWithApproval),
			checkAuth: () => Effect.sync(() => ({ status: "loggedIn" as const, account })),
		};
		await runWithDaemon(
			(baseUrl) =>
				Effect.gen(function* () {
					const client = yield* DaemonClient;
					const scope = { version: 2, projectId: null };
					const before = yield* client.providerCapabilities(scope);
					account = "bob";
					const after = yield* client.providerCapabilities(scope);
					expect(after.registry.revision).toBe(before.registry.revision + 1);
				}).pipe(withClient(baseUrl)),
			[],
			testAgentServices({ codex, claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }) }),
		);
	});

	test("enforces project overrides, stale settings and disabled profiles over authenticated RPC", async () => {
		await runWithDaemon((baseUrl, dir) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				const project = yield* client.addProject({ path: yield* makeTestRepository(join(dir, "repo")) });
				const workspace = yield* client.createWorkspace({ kind: "inPlace", projectId: project.id });
				const machine = { version: 2, projectId: null };
				const scope = { version: 2, projectId: project.id };
				const { registry, agents } = yield* client.providerCapabilities(scope);
				expect(agents.map((a) => a.kind)).toContain("codex");
				const instanceId = "codex:subscription";
				const request = {
					...machine,
					instanceId,
					expectedRevision: registry.revision,
					change: { kind: "availability", rule: "disable" },
				} as const;
				const off = yield* client.changeProvider(request);
				expect(yield* Effect.flip(client.changeProvider(request))).toMatchObject({ code: "RevisionConflict" });
				const session = {
					workspaceId: workspace.id,
					agent: "codex",
					providerInstanceId: instanceId,
					model: "replay",
					effort: null,
				} as const;
				expect((yield* Effect.flip(client.createSession(session)))._tag).toBe("AgentUnavailableError");
				const enabled = yield* client.changeProvider({
					...scope,
					instanceId,
					expectedRevision: off.revision,
					change: { kind: "availability", rule: "enable" },
				});
				const preferred = yield* client.changeProvider({
					...scope,
					instanceId,
					expectedRevision: enabled.revision,
					change: { kind: "preference", preferred: true },
				});
				expect(preferred.instances.find((p) => p.preferred)?.id).toBe(instanceId);
				expect((yield* client.providerRegistry(machine)).instances.find((p) => p.id === instanceId)?.enabled).toBe(
					false,
				);
				const chat = yield* client.createSession(session);
				yield* client.changeProvider({
					...scope,
					instanceId,
					expectedRevision: preferred.revision,
					change: { kind: "availability", rule: "inherit" },
				});
				expect(
					(yield* Effect.flip(client.sendMessage({ sessionId: chat.id, text: "hold", images: [], steer: false })))._tag,
				).toBe("AgentUnavailableError");
				expect((yield* client.providerRegistry(scope)).instances.some((p) => p.preferred)).toBe(false);
			}).pipe(withClient(baseUrl)),
		);
	});

	test("adds a project and an in-place workspace over RPC", async () => {
		const result = await runWithDaemon((baseUrl, tempDir) =>
			Effect.gen(function* () {
				const repositoryPath = yield* makeTestRepository(join(tempDir, "repo"));
				const client = yield* DaemonClient;
				const added = yield* client.addProject({ path: repositoryPath });
				const projects = yield* client.listProjects();
				const workspace = yield* client.createWorkspace({
					kind: "inPlace",
					projectId: added.id,
				});
				const workspaces = yield* client.listWorkspaces({
					projectId: added.id,
				});
				return { added, projects, workspace, workspaces };
			}).pipe(withClient(baseUrl)),
		);
		expect(result.added.name).toBe("repo");
		expect(result.added.defaultBranch).toBe("main");
		expect(result.projects.map((project) => project.id)).toEqual([result.added.id]);
		expect(result.workspace.kind).toBe("inPlace");
		expect(result.workspace.branch).toBe("main");
		expect(result.workspaces).toEqual([result.workspace]);
	});

	test("returns a tagged error with a user-facing message over RPC", async () => {
		const error = await runWithDaemon((baseUrl, tempDir) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				return yield* Effect.flip(client.addProject({ path: tempDir }));
			}).pipe(withClient(baseUrl)),
		);
		expect(error._tag).toBe("NotAGitRepositoryError");
		expect(error.message).toContain("is not a git repository");
	});

	test("lists a task inbox and refuses to resolve an unknown delivery over RPC", async () => {
		const [inbox, resolve] = await runWithDaemon((baseUrl) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				const inbox = yield* Effect.flip(client.taskInbox({ taskId: "missing" }));
				const resolve = yield* Effect.flip(client.resolveDelivery({ id: "missing", action: "dismiss" }));
				return [inbox, resolve] as const;
			}).pipe(withClient(baseUrl)),
		);
		expect(inbox).toMatchObject({ _tag: "TaskError", code: "notFound", retryable: false });
		expect(resolve).toMatchObject({
			_tag: "TaskError",
			code: "notFound",
			message: "Only uncertain deliveries can be resolved.",
		});
	});

	test("refuses an empty API key over RPC", async () => {
		const [empty, saved] = await runWithDaemon((baseUrl) =>
			Effect.gen(function* () {
				const client = yield* DaemonClient;
				const empty = yield* Effect.exit(client.setAgentApiKey({ agent: "claude", apiKey: Redacted.make("") }));
				const saved = yield* Effect.exit(
					client.setAgentApiKey({ agent: "claude", apiKey: Redacted.make("sk-ant-test") }),
				);
				return [empty, saved] as const;
			}).pipe(withClient(baseUrl)),
		);
		expect(Exit.isFailure(empty)).toBe(true);
		expect(Exit.isSuccess(saved)).toBe(true);
	});

	test("runs a session turn with an approval over RPC", async () => {
		const result = await runWithDaemon((baseUrl, tempDir) =>
			Effect.gen(function* () {
				const repositoryPath = yield* makeTestRepository(join(tempDir, "repo"));
				const client = yield* DaemonClient;
				const project = yield* client.addProject({ path: repositoryPath });
				const workspace = yield* client.createWorkspace({ kind: "inPlace", projectId: project.id });
				const session = yield* client.createSession({
					workspaceId: workspace.id,
					agent: "codex",
					model: "replay",
					effort: null,
				});
				const eventsUntil = (afterSequence: number, type: string) =>
					client.subscribeSession({ sessionId: session.id, afterSequence }).pipe(
						Stream.takeUntil((stored) => stored.event.type === type),
						Stream.runCollect,
					);
				yield* client.sendMessage({ sessionId: session.id, text: "run the tests", images: [], steer: false });
				const beforeApproval = yield* eventsUntil(-1, "approval.requested");
				yield* client.respondToApproval({ sessionId: session.id, requestId: "0", decision: "allowOnce" });
				const afterApproval = yield* eventsUntil(beforeApproval.at(-1)?.sequence ?? -1, "turn.completed");
				const [listed] = yield* client.listSessions({ workspaceId: workspace.id });
				return { events: [...beforeApproval, ...afterApproval], listed };
			}).pipe(withClient(baseUrl)),
		);
		expect(
			result.events.filter((stored) => stored.sequence !== null).map((stored) => [stored.sequence, stored.event.type]),
		).toEqual([
			[0, "session.started"],
			[1, "user.message"],
			[2, "message.completed"],
			[3, "tool.started"],
			[4, "approval.requested"],
			[5, "approval.resolved"],
			[6, "tool.completed"],
			[7, "turn.completed"],
		]);
		expect(result.listed).toMatchObject({ agent: "codex", nativeSessionId: "thread-replay" });
	});

	test("a terminal opened while its workspace is being archived is refused", async () => {
		const result = await runWithDaemon((baseUrl, tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const repositoryPath = yield* makeTestRepository(join(tempDir, "repo"));
				const client = yield* DaemonClient;
				const project = yield* client.addProject({ path: repositoryPath });
				yield* client.updateProjectScripts({ projectId: project.id, setupScript: null, runScript: SLOW_TO_STOP });
				const workspace = yield* client.createWorkspace({ kind: "inPlace", projectId: project.id });
				const run = yield* client.startRunScript({ workspaceId: workspace.id });
				yield* client.followScriptRunOutput({ scriptRunId: run.id }).pipe(Stream.take(1), Stream.runDrain);
				const archiving = yield* Effect.forkChild(client.archiveWorkspace({ workspaceId: workspace.id, force: false }));
				yield* waitForFile(join(repositoryPath, "stopping"));
				const opening = yield* Effect.forkChild(
					Effect.flip(client.openTerminal({ workspaceId: workspace.id, cols: 80, rows: 24 })),
				);
				yield* fs.writeFileString(join(repositoryPath, "release"), "");
				yield* Fiber.join(archiving);
				return {
					refused: (yield* Fiber.join(opening))._tag,
					terminals: yield* client.listTerminals({ workspaceId: workspace.id }),
				};
			}).pipe(withClient(baseUrl)),
		);
		expect(result).toEqual({ refused: "WorkspaceArchivedError", terminals: [] });
	}, 15_000);
});

test("expands a rename and refreshes external changes through the daemon", async () => {
	const result = await runWithDaemon((baseUrl, tempDir) =>
		Effect.gen(function* () {
			const root = yield* makeTestRepository(join(tempDir, "repo"));
			const fs = yield* FileSystem.FileSystem;
			const client = yield* DaemonClient;
			const project = yield* client.addProject({ path: root });
			const { id: workspaceId } = yield* client.createWorkspace({ kind: "inPlace", projectId: project.id });
			yield* runGit(root, ["mv", "README.md", "guide.md"]);
			const summary = yield* client.getWorkspaceDiff({ workspaceId });
			const expanded = yield* client.getFileDiff({ workspaceId, path: "guide.md" });
			const search = () => client.searchFiles({ workspaceId, query: "external" });
			const before = yield* search();
			yield* fs.writeFileString(join(root, "external.txt"), "first\n");
			yield* Effect.sleep("1100 millis");
			const after = yield* search();
			yield* fs.writeFileString(join(root, "external.txt"), "second\n");
			const changed = yield* client.getWorkspaceDiff({ workspaceId });
			return { summary, expanded, before, after, changed };
		}).pipe(withClient(baseUrl)),
	);
	expect(result.expanded).toEqual(result.summary.files[0] ?? null);
	expect(result.expanded?.oldPath).toBe("README.md");
	expect(result.before).toEqual([]);
	expect(result.after).toEqual(["external.txt"]);
	expect(result.changed.files.find((file) => file.path === "external.txt")?.content).toMatchObject({
		kind: "text",
		hunks: [{ lines: [{ text: "second" }] }],
	});
});

// Each is one plain word, so only its field name or its place in an error can keep it out.
const MARKERS = {
	prompt: "markerprompt",
	reply: "markerreply",
	command: "markercommand",
	output: "markeroutput",
	failure: "markerfailure",
	apiKey: "markerapikey",
	project: "markerproject",
	branch: "markerbranch",
	commitMessage: "markercommit",
	hookOutput: "markerhook",
	unknownId: "markerid",
	traceId: "markertrace",
	token: TEST_TOKEN,
};

const markedTurns: Recording["turns"] = [
	[
		{
			type: "tool.started",
			itemId: "command",
			tool: { kind: "command", command: MARKERS.command, cwd: `/${MARKERS.project}` },
		},
		{ type: "tool.delta", itemId: "command", text: MARKERS.output },
		{
			type: "tool.completed",
			itemId: "command",
			tool: { kind: "command", command: MARKERS.command, cwd: `/${MARKERS.project}` },
			status: "completed",
			output: MARKERS.output,
		},
		{ type: "message.delta", itemId: "reply", text: MARKERS.reply },
		{ type: "message.completed", itemId: "reply", text: MARKERS.reply },
		{ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } },
	],
	[{ type: "turn.completed", turnId: "turn-2", result: { status: "failed", message: MARKERS.failure } }],
];

// Runs a daemon that writes its log files and, with a URL, exports them. Its files are read after it stopped.
const runObserved = <A, E>(
	otlpUrl: string,
	program: (client: DaemonClient["Service"], tempDir: string) => Effect.Effect<A, E, BunServices.BunServices>,
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const tempDir = yield* fs.makeTempDirectoryScoped();
		const config = testDaemonConfig(join(tempDir, "data"));
		const replay = makeReplayAdapter({ kind: "codex", nativeSessionId: "thread", turns: markedTurns });
		const agents = testAgentServices({
			codex: replay,
			claude: {
				...makeReplayAdapter({ kind: "claude", nativeSessionId: "thread", turns: [] }),
				listModels: () =>
					Effect.fail(
						new AgentProtocolError({
							message: `${MARKERS.failure}\n    at ${MARKERS.failure} (/${MARKERS.project}/src/${MARKERS.failure}.ts:1:1)`,
							cause: { code: -32000, message: MARKERS.failure },
						}),
					),
			},
		});
		const result = yield* Effect.gen(function* () {
			const { address } = yield* HttpServer.HttpServer;
			const client = Effect.flatMap(DaemonClient, (daemon) => program(daemon, tempDir));
			return yield* client.pipe(withClient(HttpServer.formatAddress(address)));
		}).pipe(
			Effect.provide(
				DaemonServer.pipe(
					Layer.provide([config, agents, testProcessRegistry]),
					Layer.provide(Observability.pipe(Layer.provide(config))),
				),
			),
			Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ OCTOPUS_OTLP_URL: otlpUrl })),
			// Turns other test files ran in this process would be counted too.
			Effect.provideService(Metric.MetricRegistry, new Map()),
		);
		const read = (name: string) => fs.readFileString(join(tempDir, "data", LOG_DIRECTORY_NAME, name));
		return {
			result,
			log: yield* Effect.option(read(LOG_FILE_NAME)),
			trace: yield* Effect.option(read(TRACE_FILE_NAME)),
		};
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer));

const sendAndWait = Effect.fnUntraced(function* (client: DaemonClient["Service"], sessionId: string, turns: number) {
	yield* client.sendMessage({ sessionId, text: MARKERS.prompt, images: [], steer: false });
	yield* client.subscribeSession({ sessionId, afterSequence: -1 }).pipe(
		Stream.filter(({ event }) => event.type === "turn.completed"),
		Stream.take(turns),
		Stream.runDrain,
	);
});

const openSession = Effect.fnUntraced(function* (client: DaemonClient["Service"], tempDir: string) {
	const path = yield* makeTestRepository(join(tempDir, MARKERS.project));
	yield* runGit(path, ["switch", "-c", MARKERS.branch]);
	const project = yield* client.addProject({ path });
	const workspace = yield* client.createWorkspace({ kind: "inPlace", projectId: project.id });
	const session = yield* client.createSession({
		workspaceId: workspace.id,
		agent: "codex",
		model: "replay",
		effort: null,
	});
	return { path, workspaceId: workspace.id, sessionId: session.id };
});

describe("Observability", () => {
	test("records turns and failures without anything private in the files or the export", async () => {
		const received: Array<{ readonly path: string; readonly body: string }> = [];
		const receiver = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (request) => {
				received.push({ path: new URL(request.url).pathname, body: await request.text() });
				return new Response("{}", { headers: { "content-type": "application/json" } });
			},
		});
		const { log, trace } = await runObserved(receiver.url.href, (client, tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const { path, workspaceId, sessionId } = yield* openSession(client, tempDir);
				yield* sendAndWait(client, sessionId, 1);
				yield* sendAndWait(client, sessionId, 2);
				yield* client.setAgentApiKey({ agent: "claude", apiKey: Redacted.make(MARKERS.apiKey) });
				yield* client.listAgents();
				yield* Effect.flip(
					client.sendMessage({ sessionId: MARKERS.unknownId, text: MARKERS.prompt, images: [], steer: false }),
				).pipe(Effect.withParentSpan(Tracer.externalSpan({ traceId: MARKERS.traceId, spanId: MARKERS.traceId })));
				const task = yield* client.createTask({
					workspaceId,
					parentId: null,
					dependsOn: [],
					agent: "codex",
					model: "replay",
					prompt: MARKERS.prompt,
					isolated: false,
					checkpoint: null,
				});
				const refused = client.controlTask({ id: task.id, action: "delegate", text: `{"${MARKERS.prompt}` });
				expect(yield* Effect.flip(refused)).toMatchObject({ _tag: "TaskError", code: "invalidInput" });
				yield* fs.writeFileString(
					join(path, ".git", "hooks", "pre-commit"),
					`#!/bin/sh\necho ${MARKERS.hookOutput} >&2; exit 1`,
					{
						mode: 0o755,
					},
				);
				yield* fs.writeFileString(join(path, "changed.txt"), MARKERS.output);
				yield* Effect.flip(client.commit({ workspaceId, message: MARKERS.commitMessage, paths: null }));
			}),
		).pipe(Effect.ensuring(Effect.promise(() => receiver.stop(true))), Effect.runPromise);

		const files = { log: Option.getOrThrow(log), trace: Option.getOrThrow(trace) };
		const exported = received.map(({ body }) => body).join("\n");
		for (const [name, marker] of Object.entries(MARKERS)) {
			for (const [target, text] of Object.entries({ ...files, exported })) {
				expect({ name, target, leaked: text.includes(marker) }).toEqual({ name, target, leaked: false });
			}
		}
		// It still says what happened and where.
		expect(files.log).toContain('"message":"git commit failed"');
		expect(files.log).toMatch(/"type":"GitCommandError","message":"exitCode=1","at":"git\/runGit\.ts:\d+"/);
		expect(files.log).toContain('"type":"Error","message":"code=-32000"');
		// A refused task command is logged once, with its code and what caused it.
		const refusals = files.log.split("\n").filter((line) => line.includes('"message":"Task command failed"'));
		expect(refusals).toHaveLength(1);
		expect(refusals[0]).toContain('"code":"invalidInput","retryable":false');
		expect(refusals[0]).toMatch(/"type":"TaskError","message":"code=invalidInput.*"type":"SchemaError"/);
		expect(files.trace).toMatch(/"name":"Orchestrator.control".*"message":"code=invalidInput/);
		expect(files.trace).toContain("SessionNotFoundError");
		expect(files.trace).toMatch(/"name":"SessionService.turn","durationMs":[\d.]+,"outcome":"success"/);
		expect(files.trace).toMatch(/"name":"SessionService.turn","durationMs":[\d.]+,"outcome":"failure"/);
		expect(files.trace).toContain('"name":"octopus.turn.duration","agent":"codex","outcome":"failed","count":1');
		expect(files.trace).not.toContain('"name":"sqlite"');
		expect(new Set(received.map(({ path }) => path))).toEqual(new Set(["/v1/logs", "/v1/metrics", "/v1/traces"]));
		expect(exported).toContain("SessionService.turn");
		expect(exported).toContain("git commit failed");
	}, 20_000);

	test("starts and finishes a turn when the log folder cannot be made and the server never answers", async () => {
		const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
		const { log } = await Effect.gen(function* () {
			return yield* runObserved(silent.url.href, (client, tempDir) =>
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const logs = join(tempDir, "data", LOG_DIRECTORY_NAME);
					yield* fs.remove(logs, { recursive: true });
					yield* fs.writeFileString(logs, "in the way");
					const { sessionId } = yield* openSession(client, tempDir);
					yield* sendAndWait(client, sessionId, 1);
				}),
			);
		}).pipe(Effect.ensuring(Effect.promise(() => silent.stop(true))), Effect.runPromise);
		expect(Option.isNone(log)).toBe(true);
	}, 20_000);
});
