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

// Explicit opt-in only. Uses the installed CLIs and consumes subscription quota.
const models = { codex: Bun.env.OCTOPUS_LIVE_CODEX_MODEL, claude: Bun.env.OCTOPUS_LIVE_CLAUDE_MODEL };
type Kind = keyof typeof models;

const live = (lead: Kind, worker: Kind) => {
	const leadModel = models[lead];
	const workerModel = models[worker];
	if (!leadModel || !workerModel) return;
	const target =
		lead === worker
			? "a research worker"
			: `a research worker with agent ${worker}, providerInstanceId ${worker}:subscription, environmentId local and model ${workerModel}`;
	test(`real ${lead} lead wakes after ending its turn and receives the ${worker} worker result`, async () => {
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
				yield* sessions.setAuthMode(lead, "subscription");
				yield* sessions.setAuthMode(worker, "subscription");
				const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
				yield* projects.setTrust(project.id, true);
				const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
				const input = {
					workspaceId: workspace.id,
					requestId: "lead",
					parentId: null,
					dependsOn: [],
					agent: lead,
					model: leadModel,
					isolated: false,
					checkpoint: null,
					prompt: `Use delegate_task exactly once to ask ${target} to reply precisely PINE482. Immediately end your first turn with ONLY the word PENDING without waiting, checking status, or using other tools. When the daemon sends the child result as a follow-up, reply ONLY with the worker code followed by DONE.`,
				} as const;
				const created = yield* tasks.create(input);
				expect((yield* tasks.create(input)).id).toBe(created.id);
				expect(yield* Effect.isFailure(tasks.create({ ...input, prompt: "duplicate" }))).toBe(true);
				yield* tasks.watch(workspace.id).pipe(
					Stream.filter((u) =>
						u.tasks.some((t) => t.id === created.id && ["completed", "failed", "interrupted"].includes(t.status)),
					),
					Stream.runHead,
					Effect.timeout("240 seconds"),
				);
				const rows = yield* tasks.list(workspace.id);
				expect(rows).toHaveLength(2);
				const parent = rows.find((r) => r.id === created.id);
				const child = rows.find((r) => r.parentId === created.id);
				expect(child?.agent).toBe(worker);
				expect(child?.model).toBe(workerModel);
				if (worker === "codex") expect(child?.executionWorkspaceId).toBe(workspace.id);
				expect(child?.result.trim()).toBe("PINE482");
				expect(parent?.result.replace(/\s/g, "")).toBe("PINE482DONE");
				if (!parent?.sessionId || !child?.sessionId) throw Error("Missing session");
				const history = yield* sessions.history(parent.sessionId, null, 100);
				expect(history.filter((row) => row.event.type === "turn.completed")).toHaveLength(2);
				expect(history.some(({ event }) => event.type === "message.completed" && event.text.trim() === "PENDING")).toBe(
					true,
				);
				// Claude reports context usage after each turn. Rate limit windows arrive only when the SDK sends them.
				for (const [kind, id] of [
					[lead, parent.sessionId],
					[worker, child.sessionId],
				] as const) {
					if (kind !== "claude") continue;
					const events = (yield* sessions.history(id, null, 200)).map((row) => row.event);
					expect(events.some((event) => event.type === "usage.updated" && event.contextTokens > 0)).toBe(true);
					console.log(
						`claude rate limit events: ${events.filter((event) => event.type === "rateLimit.updated").length}`,
					);
				}
			}).pipe(Effect.provide(services));
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);
	}, 300000);
};

live("codex", "codex");
live("codex", "claude");
live("claude", "codex");
