import { runInTempDir, withServices } from "../testing/runServiceTest.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { Orchestrator } from "./Orchestrator.ts";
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

test(
	"selective handoff keeps permissions and isolates the continuation exactly once",
	() =>
		runInTempDir((dir) =>
			withServices(join(dir, "data"))(
				Effect.gen(function* () {
					const projects = yield* ProjectService;
					const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
					yield* projects.setTrust(project.id, true);
					const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
					const store = yield* makeTaskStore;
					const tasks = yield* Orchestrator;
					const original = yield* store.create(
						{
							workspaceId: workspace.id,
							agent: "claude",
							model: "replay",
							role: "review",
							isolated: false,
							parentId: null,
							dependsOn: [],
							checkpoint: null,
							prompt: "excluded objective",
						},
						workspace.id,
						["excluded mailbox"],
					);
					yield* store.save(original, { status: "completed", result: "excluded result", attempt: 1 }, "completed", "");
					const target = {
						agent: "codex",
						model: "replay",
						workspace: "isolated",
						include: { objective: false, progress: true, files: false, findings: false, outstanding: false },
					};
					expect(yield* Effect.isFailure(tasks.control(original.id, "handoff", JSON.stringify(target)))).toBe(true);
					const body = JSON.stringify({ ...target, instructions: "Check the README" });
					const id = yield* tasks.control(original.id, "handoff", body, "copy");
					expect(yield* tasks.control(original.id, "handoff", body, "copy")).toBe(id);
					const row = yield* store
						.get(id)
						.pipe(
							Effect.repeat({ schedule: Schedule.spaced("30 millis"), until: (r) => !!r.executionWorkspaceId }),
							Effect.timeout("5 seconds"),
						);
					expect(row.executionWorkspaceId).not.toBe(workspace.id);
					expect(row.role).toBe("review");
					expect(row.agent).toBe("codex");
					expect(row.prompt).toContain("Check the README");
					expect(row.prompt + row.messages.join("")).not.toContain("excluded");
					expect(row.messages.join("")).not.toContain("workspace");
					expect(row.messages.join("")).toContain("completed");
					yield* tasks.control(id, "cancel", "");
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	10000,
);
