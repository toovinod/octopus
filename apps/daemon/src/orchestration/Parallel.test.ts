import { commandWithApproval, testAgentServices } from "../testing/testAgentServices.ts";
import { runInTempDir, withServices } from "../testing/runServiceTest.ts";
import { makeReplayAdapter } from "../agents/replay/ReplayAdapter.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import type { AgentAdapter } from "../agents/AgentAdapter.ts";
import type { TaskInvoke } from "../agents/TaskTools.ts";
import { callTask } from "../agents/TaskTools.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { Effect, Schedule } from "effect";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "bun:test";
const base = makeReplayAdapter(commandWithApproval);
for (const n of [1, 4, 12, 20, 40, 64]) {
	test(`ordinary chat launches ${n} overlapping readers and deduplicates retries`, async () => {
		const tools: (TaskInvoke | undefined)[] = [];
		const codex: AgentAdapter = {
			...base,
			capabilities: { ...base.capabilities, modes: [...base.capabilities.modes, "readOnly"] },
			startSession(input) {
				tools.push(input.taskInvoke);
				return base.startSession(input);
			},
		};
		await runInTempDir((dir) =>
			withServices(
				join(dir, "data"),
				testAgentServices({ codex, claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }) }),
			)(
				Effect.gen(function* () {
					const projects = yield* ProjectService;
					const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
					yield* projects.setTrust(project.id, true);
					const ws = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
					const s = yield* SessionService,
						o = yield* Orchestrator;
					const lead = yield* s.create({ workspaceId: ws.id, agent: "codex", model: "replay", effort: null });
					yield* s.sendMessage(lead.id, "delegate", [], false);
					assert(tools[0]);
					if (n === 1) {
						const discovery = yield* callTask(tools[0], "provider_capabilities", {});
						assert(discovery.success);
						assert.match(discovery.text, /codex:subscription/);
						assert(!discovery.text.includes('"account"'));
					}
					assert.equal((yield* o.list(ws.id)).length, 0);
					const start = performance.now();
					const invoke = tools[0];
					const submit = (i: number) =>
						callTask(invoke, "delegate_task", { requestId: String(i), role: "research", prompt: `read ${i}` });
					const res = yield* Effect.forEach(
						Array.from({ length: n }, (_, i) => i),
						submit,
						{ concurrency: "unbounded" },
					);
					for (const r of res) assert(r.success, r.text);
					const accepted = performance.now();
					assert.equal((yield* submit(0)).text, res[0]?.text);
					const rows = yield* o.list(ws.id).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("25 millis"),
							until: (r) =>
								r.filter((t) => t.status === "awaitingApproval").length === n + 1 ||
								r.some((t) => t.status === "failed"),
						}),
						Effect.timeout("45 seconds"),
					);
					assert.equal(rows.length, n + 1);
					assert(
						rows.every((t) => t.status === "awaitingApproval"),
						JSON.stringify(rows.find((t) => t.status === "failed")),
					);
					assert(tools.slice(1).every((x) => x === undefined));
					console.log(
						"STAGE",
						n,
						"accepted ms",
						Math.round(accepted - start),
						"all active ms",
						Math.round(performance.now() - start),
						"sessions",
						tools.length,
					);
					if (n === 20) {
						const worker = rows.find((row) => row.sharedRead);
						assert(worker?.sessionId);
						assert(
							yield* Effect.isFailure(
								s.updateSettings(worker.sessionId, { model: "replay", effort: null, mode: "ask" }),
							),
						);
						for (const invalid of [
							{ environmentId: "other" },
							{ providerInstanceId: "codex:unknown" },
							{ permission: "ask" },
						]) {
							const rejected = yield* callTask(invoke, "delegate_task", {
								requestId: "refused",
								prompt: "inspect",
								role: "research",
								...invalid,
							});
							assert(!rejected.success);
						}
						assert.equal((yield* o.list(ws.id)).length, n + 1);
						const nested = yield* callTask(tools[0], "delegate_task", {
							requestId: "branch",
							role: "research",
							prompt: "coordinate",
							coordinate: true,
						});
						assert(nested.success, nested.text);
						for (let j = 0; j < 6; j++) {
							yield* Effect.suspend(() => Effect.succeed(tools.at(-1))).pipe(
								Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (x) => !!x && x !== tools[0] }),
								Effect.timeout("5 seconds"),
							);
							const current = tools.at(-1);
							assert(current);
							yield* Effect.sleep("150 millis");
							const r = yield* callTask(current, "delegate_task", {
								requestId: `node${j}`,
								role: "research",
								prompt: `branch ${j}`,
								coordinate: true,
							});
							assert(r.success, r.text);
							yield* Effect.suspend(() => Effect.succeed(tools.at(-1))).pipe(
								Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (x) => !!x && x !== current }),
								Effect.timeout("5 seconds"),
							);
						}
						console.log("nested", tools.length);
						const root = (yield* o.list(ws.id)).find((t) => t.parentId === null);
						assert(root);
						yield* o.control(root.id, "cancel", "");
						assert((yield* o.list(ws.id)).every((t) => t.status === "cancelled"));
						yield* s.list(ws.id).pipe(
							Effect.repeat({
								schedule: Schedule.spaced("20 millis"),
								until: (rows) => rows.every((row) => !["running", "awaitingApproval"].includes(row.status)),
							}),
							Effect.timeout("5 seconds"),
						);
						const switched = yield* s.updateSettings(
							lead.id,
							{ model: "replay", effort: null, mode: "ask" },
							"claude",
							"codex",
						);
						assert.equal(switched.agent, "claude");
					}
				}),
			),
		);
	}, 50000);
}

for (const source of ["claude", "codex"] as const) {
	test(`replay delegates from ${source} to a named account on the other adapter`, async () => {
		const target = source === "claude" ? "codex" : "claude";
		let invoke: TaskInvoke | undefined;
		const adapter = (kind: "codex" | "claude"): AgentAdapter => {
			const replay = makeReplayAdapter({ ...commandWithApproval, kind });
			return {
				...replay,
				capabilities: { ...replay.capabilities, modes: [...replay.capabilities.modes, "readOnly"] },
				startSession(input) {
					if (kind === source) invoke = input.taskInvoke;
					return replay.startSession(input);
				},
			};
		};
		await runInTempDir((dir) =>
			withServices(
				join(dir, "data"),
				testAgentServices({ codex: adapter("codex"), claude: adapter("claude") }),
			)(
				Effect.gen(function* () {
					const projects = yield* ProjectService;
					const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
					yield* projects.setTrust(project.id, true);
					const ws = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
					const s = yield* SessionService;
					const tasks = yield* Orchestrator;
					const view = yield* s.registry.add({ agent: target, displayName: "Work", expectedRevision: 0 });
					const instance = view.instances.find((p) => p.displayName === "Work");
					assert(instance);
					const session = yield* s.create({ workspaceId: ws.id, agent: source, model: "replay", effort: "low" });
					yield* s.sendMessage(session.id, "delegate", [], false);
					assert(invoke);
					const result = yield* callTask(invoke, "delegate_task", {
						requestId: "reader",
						agent: target,
						providerInstanceId: instance.id,
						role: "research",
						model: "replay",
						effort: "high",
						prompt: "read",
					});
					assert(result.success, result.text);
					const rows = yield* tasks.list(ws.id).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("20 millis"),
							until: (r) => r.some((t) => t.parentId && ["awaitingApproval", "failed"].includes(t.status)),
						}),
						Effect.timeout("12 seconds"),
					);
					const child = rows.find((t) => t.parentId);
					assert.equal(child?.status, "awaitingApproval");
					assert.equal(child.providerInstanceId, instance.id);
					assert(child.sessionId && child.executionWorkspaceId);
					const bound = yield* s.findSession(child.executionWorkspaceId, child.sessionId);
					assert.equal(bound?.agent, target);
					assert.equal(bound?.providerInstanceId, instance.id);
					assert.equal(bound?.effort, "high");
					yield* tasks.control(child.parentId ?? "", "cancel", "");
				}),
			),
		);
	}, 20000);
}
