import { TEST_ORIGIN, TEST_TOKEN, testDaemonConfig } from "../testing/testDaemonConfig.ts";
import { Effect, Exit, Fiber, FileSystem, Layer, Logger, Redacted, Stream } from "effect";
import { commandWithApproval, testAgentServices } from "../testing/testAgentServices.ts";
import { SLOW_TO_STOP, waitForFile } from "../testing/processTesting.ts";
import { testProcessRegistry } from "../testing/testProcessRegistry.ts";
import { makeReplayAdapter } from "../agents/replay/ReplayAdapter.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import packageJson from "../../package.json" with { type: "json" };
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
		expect(inbox._tag).toBe("TaskError");
		expect(resolve).toMatchObject({ _tag: "TaskError", message: "Only uncertain deliveries can be resolved." });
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
