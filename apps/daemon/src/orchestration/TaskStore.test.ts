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
			expect((yield* store.save(integrated, { status: "running" })).worktreeOutcome).toBeNull();
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
	));
