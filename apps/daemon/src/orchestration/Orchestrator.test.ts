import { runInTempDir, withServices } from "../testing/runServiceTest.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { makeTaskStore } from "./TaskStore.ts";
import { SecureRandom } from "effect/crypto";
import { Effect, Schedule } from "effect";
import { expect, test } from "bun:test";
import { join } from "node:path";

test("startup delivers a pending follow-up even if the first turn finished while starting", () =>
	runInTempDir((dir) =>
		Effect.gen(function* () {
			const data = join(dir, "data");
			const taskId = yield* withServices(data)(
				Effect.gen(function* () {
					const projects = yield* ProjectService;
					const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
					yield* projects.setTrust(project.id, true);
					const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
					const settings = { workspaceId: workspace.id, agent: "codex", model: "replay" } as const;
					const session = yield* (yield* SessionService).create({ ...settings, effort: null });
					const store = yield* makeTaskStore;
					const task = yield* store.create({
						...settings,
						isolated: false,
						parentId: null,
						dependsOn: [],
						checkpoint: null,
						prompt: "inspect",
					});
					yield* store.save(
						task,
						{ status: "starting", attempt: 1, sessionId: session.id, executionWorkspaceId: workspace.id },
						"starting",
						"",
						[
							{
								id: "first-result",
								taskId: task.id,
								attempt: 1,
								kind: "result",
								body: "run tests",
								status: "pending",
								createdAt: task.updatedAt,
							},
						],
					);
					return task.id;
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			);
			yield* withServices(data)(
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const row = yield* store
						.get(taskId)
						.pipe(
							Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (t) => t.status === "awaitingApproval" }),
							Effect.timeout("3 seconds"),
						);
					expect(row.attempt).toBe(1);
					expect((yield* store.diagnostics(taskId, null)).dispatches).toEqual([
						{ attempt: 1, kind: "result", status: "sent", count: 1 },
					]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			);
		}),
	));
