import { AgentServices, DaemonServices } from "../server/DaemonServices.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProcessRegistry } from "../processes/ProcessRegistry.ts";
import { testDaemonConfig } from "../testing/testDaemonConfig.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { Effect, Layer, Stream, FileSystem } from "effect";
import { BunServices } from "@effect/platform-bun";
import { Orchestrator } from "./Orchestrator.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";

// Explicit opt-in only. Uses the installed CLI and consumes subscription quota.
const model = Bun.env.OCTOPUS_LIVE_CODEX_MODEL;
if (model)
	test("real Codex lead wakes after ending its turn and receives the isolated worker result", async () => {
		await Effect.gen(function* () {
			const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
			const services = DaemonServices.pipe(
				Layer.provide(AgentServices),
				Layer.provide(ProcessRegistry.layer),
				Layer.provide(testDaemonConfig(join(dir, "data"))),
			);
			yield* Effect.gen(function* () {
				const tasks = yield* Orchestrator;
				const projects = yield* ProjectService;
				const sessions = yield* SessionService;
				yield* sessions.setAuthMode("codex", "subscription");
				const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
				yield* projects.setTrust(project.id, true);
				const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
				const input = {
					workspaceId: workspace.id,
					requestId: "lead",
					parentId: null,
					dependsOn: [],
					agent: "codex",
					model,
					isolated: false,
					checkpoint: null,
					team: { agent: "codex", model, maxChildren: 1, maxParallel: 1 },
					prompt:
						"Use delegate_task exactly once to ask a research worker to reply precisely PINE482. Immediately end your first turn with ONLY the word PENDING without waiting, checking status, or using other tools. When the daemon sends the child result as a follow-up, reply ONLY with the worker code followed by DONE.",
				} as const;
				const lead = yield* tasks.create(input);
				expect((yield* tasks.create(input)).id).toBe(lead.id);
				expect(yield* Effect.isFailure(tasks.create({ ...input, prompt: "duplicate" }))).toBe(true);
				yield* tasks.watch(workspace.id).pipe(
					Stream.filter((u) =>
						u.tasks.some((t) => t.id === lead.id && ["completed", "failed", "interrupted"].includes(t.status)),
					),
					Stream.runHead,
					Effect.timeout("150 seconds"),
				);
				const rows = yield* tasks.list(workspace.id);
				expect(rows).toHaveLength(2);
				const parent = rows.find((r) => r.id === lead.id);
				const child = rows.find((r) => r.parentId === lead.id);
				expect(child?.executionWorkspaceId).not.toBe(workspace.id);
				expect(child?.result.trim()).toBe("PINE482");
				expect(parent?.result.replace(/\s/g, "")).toBe("PINE482DONE");
				if (!parent?.sessionId) throw Error("Missing lead session");
				const history = yield* sessions.history(parent.sessionId, null, 100);
				expect(history.filter((row) => row.event.type === "turn.completed")).toHaveLength(2);
				expect(history.some(({ event }) => event.type === "message.completed" && event.text.trim() === "PENDING")).toBe(
					true,
				);
			}).pipe(Effect.provide(services));
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);
	}, 180000);
