import { agentSession, sessionEvent, task, taskRun } from "../database/schema.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { runServiceTest } from "../testing/runServiceTest.ts";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import { Effect, Stream, Option } from "effect";
import { makeTaskStore } from "./TaskStore.ts";
import { SecureRandom } from "effect/crypto";
import { test, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { join } from "node:path";

test("journal restores missing task and run projections, isolates receipts and closes outstanding work", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const store = yield* makeTaskStore;
			const project = yield* (yield* ProjectService).add(yield* makeTestRepository(join(dir, "repo")));
			const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
			const db = yield* LocalDatabase;
			const input = {
				workspaceId: workspace.id,
				parentId: null,
				dependsOn: [],
				agent: "codex",
				model: "model",
				isolated: false,
				prompt: "inspect",
				checkpoint: null,
			} as const;
			const row = yield* store.create(input, null, [], { id: "once", fingerprint: "hash" });
			expect(yield* store.receipt("once", "hash")).toBe(row.id);
			expect(yield* Effect.isFailure(store.receipt("once", "other"))).toBe(true);
			expect(yield* Effect.isFailure(store.create(input, null, [], { id: "once", fingerprint: "hash" }))).toBe(true);
			expect(yield* store.list(workspace.id)).toHaveLength(1);
			const started = yield* store.save(row, { status: "starting", attempt: 1 }, "starting", "", [
				{
					taskId: row.id,
					attempt: 1,
					kind: "launch",
					id: "dispatch",
					body: "",
					status: "pending",
					createdAt: row.updatedAt,
				},
			]);
			expect(yield* store.pendingFor(row.id, 1)).toHaveLength(1);
			expect((yield* store.diagnostics(row.id, null)).dispatches).toEqual([
				{ kind: "launch", attempt: 1, status: "pending", count: 1 },
			]);
			const failed = yield* store.save(started, { status: "failed", result: "failed", sessionId: "first-session" });
			expect(yield* store.pendingFor(row.id, 1)).toHaveLength(0);
			const queued = yield* store.save(failed, { status: "queued", result: "" });
			const finished = yield* store.save(queued, {
				status: "completed",
				attempt: 2,
				result: "ok",
				sessionId: "retry-session",
			});
			yield* db.query((client) => client.delete(task).where(eq(task.id, row.id)));
			yield* store.recover;
			yield* store.recover;
			expect(yield* store.get(row.id)).toEqual(finished);
			expect(yield* store.origin("first-session")).toEqual({ workspaceId: workspace.id, taskId: row.id, attempt: 1 });
			expect(yield* store.origin("retry-session")).toEqual({ workspaceId: workspace.id, taskId: row.id, attempt: 2 });
			expect(yield* store.origin("ordinary-chat")).toBeNull();
			const runs = yield* db.query((client) =>
				client.select().from(taskRun).where(eq(taskRun.taskId, row.id)).orderBy(taskRun.attempt),
			);
			expect(runs.map((run) => run.result)).toEqual(["failed", "ok"]);
			expect((yield* store.diagnostics(row.id, 2)).runs.map((r) => r.result)).toEqual(["failed"]);
			yield* db.query((client) =>
				client.insert(agentSession).values({
					id: "first-session",
					workspaceId: workspace.id,
					agent: "codex",
					model: "model",
					authMode: "subscription",
					status: "idle",
					createdAt: row.updatedAt,
					updatedAt: row.updatedAt,
				}),
			);
			yield* db.query((client) =>
				client.insert(sessionEvent).values(
					[100, 0].map((contextTokens, i) => ({
						id: String(i),
						sessionId: "first-session",
						sequence: i + 1,
						type: "usage.updated",
						payload: { type: "usage.updated", contextTokens, contextWindow: null },
						createdAt: row.updatedAt,
					})),
				),
			);
			expect((yield* store.diagnostics(row.id, null)).runs.map((r) => r.usage)).toEqual([
				null,
				{ contextTokens: 0, contextWindow: null },
			]);
			const snapshot = Option.getOrThrow(yield* Stream.runHead(store.watch(workspace.id)));
			expect(snapshot.tasks).toEqual([finished]);
			expect(snapshot.events.map((e) => e.kind)).toEqual(["queued", "starting", "failed", "queued", "completed"]);
			const integrated = yield* store.save(finished, { worktreeOutcome: "integrated" }, "integrated");
			yield* db.query((client) => client.delete(task).where(eq(task.id, row.id)));
			yield* store.recover;
			expect((yield* store.get(row.id)).worktreeOutcome).toBe("integrated");
			const running = yield* store.save(integrated, { status: "running", sessionId: "first-session" });
			expect(running.worktreeOutcome).toBeNull();
			// Cancelling disarms the chat in the same commit, so a crash before it is stopped cannot restart it later.
			const pause = { since: row.updatedAt, resetsAt: row.updatedAt, state: "waiting", continued: 0 } as const;
			const limitPause = { ...pause, continueAtReset: true };
			yield* db.query((client) => client.update(agentSession).set({ limitPause }));
			yield* store.save(running, { status: "cancelled" });
			const [chat] = yield* db.query((client) => client.select().from(agentSession));
			expect(chat?.limitPause).toEqual({ ...limitPause, continueAtReset: false });
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
	));

const inboxFixture = (dir: string) =>
	Effect.gen(function* () {
		const store = yield* makeTaskStore;
		const project = yield* (yield* ProjectService).add(yield* makeTestRepository(join(dir, "repo")));
		const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
		const lead = yield* store.create({
			workspaceId: workspace.id,
			parentId: null,
			dependsOn: [],
			agent: "codex",
			model: "model",
			isolated: false,
			prompt: "lead",
			checkpoint: null,
		});
		const running = yield* store.save(lead, { status: "running", attempt: 1, sessionId: "lead-session" });
		const result = (id: string, status: string, completionId: string | null = id) => ({
			id,
			taskId: lead.id,
			attempt: 1,
			kind: "result",
			sender: "child",
			body: id,
			status,
			completionId,
			createdAt: running.updatedAt,
		});
		return { store, running, result };
	});

test("a terminal task retains pending results and marks claimed wakes uncertain", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { store, running, result } = yield* inboxFixture(dir);
			yield* store.save(running, {}, "updated", "", [
				result("waiting", "pending"),
				{ ...result("claimed", "dispatching"), generation: "g1" },
				{ ...result("note", "pending", null), kind: "message" },
				{ ...result("sending", "dispatching", null), kind: "message", generation: "g2" },
				{ ...result("start", "dispatching", null), kind: "launch" },
			]);
			yield* store.save(yield* store.get(running.id), { status: "cancelled" });
			const statuses = Object.fromEntries(
				(yield* store.diagnostics(running.id, null)).dispatches.map((d) => [`${d.kind}:${d.status}`, d.count]),
			);
			expect(statuses).toEqual({
				"result:retained": 1,
				"result:uncertain": 1,
				"message:closed": 1,
				"message:uncertain": 1,
				"launch:closed": 1,
			});
			expect((yield* store.inbox(running.id)).map((row) => row.id).sort()).toEqual(["claimed", "sending", "waiting"]);
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("a repeated completion inserts one row", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { store, running, result } = yield* inboxFixture(dir);
			yield* store.save(running, {}, "updated", "", [result("first", "pending", "child:1:7")]);
			yield* store.save(yield* store.get(running.id), {}, "updated", "", [result("second", "pending", "child:1:7")]);
			expect((yield* store.inbox(running.id)).map((row) => row.id)).toEqual(["first"]);
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("mark only transitions rows in the expected state", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { store, running, result } = yield* inboxFixture(dir);
			yield* store.save(running, {}, "updated", "", [result("a", "pending"), result("b", "dispatching")]);
			expect(yield* store.mark(["a", "b"], "observed", ["pending", "retained"])).toEqual(["a"]);
			expect(yield* store.mark(["a"], "dispatching", ["pending"])).toEqual([]);
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
	));
