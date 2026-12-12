import { TEST_ORIGIN, TEST_TOKEN, testDaemonConfig } from "../testing/testDaemonConfig.ts";
import { Effect, Exit, Fiber, FileSystem, Layer, Logger, Redacted, Stream } from "effect";
import { SLOW_TO_STOP, waitForFile } from "../testing/processTesting.ts";
import { testProcessRegistry } from "../testing/testProcessRegistry.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { testAgentServices } from "../testing/testAgentServices.ts";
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
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const tempDir = yield* fs.makeTempDirectoryScoped();
		return yield* Effect.gen(function* () {
			const { address } = yield* HttpServer.HttpServer;
			return yield* program(HttpServer.formatAddress(address), tempDir);
		}).pipe(
			Effect.provide(
				DaemonServer.pipe(
					Layer.provide([testDaemonConfig(join(tempDir, "data")), testAgentServices(), testProcessRegistry]),
				),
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
