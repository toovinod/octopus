import { commandWithApproval, testAgentServices } from "../testing/testAgentServices.ts";
import { runInTempDir, withServices } from "../testing/runServiceTest.ts";
import { makeReplayAdapter } from "../agents/replay/ReplayAdapter.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { callTask, type TaskInvoke } from "../agents/TaskTools.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import type { AgentAdapter } from "../agents/AgentAdapter.ts";
import type { AgentEvent } from "@repo/contracts/AgentEvent";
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

// A lead chat whose first turn waits for approval while it delegates, then answers each follow-up in one turn.
// Children replay the same recording, so each waits at its approval until the test answers it.
const reply = (text: string): AgentEvent[] => [
	{ type: "message.completed", itemId: `reply-${text}`, text },
	{ type: "turn.completed", turnId: `turn-${text}`, result: { status: "completed" } },
];
const delegationHarness = <A, E>(
	dir: string,
	body: (h: {
		lead: string;
		workspaceId: string;
		invoke: TaskInvoke;
		tools: (TaskInvoke | undefined)[];
	}) => Effect.Effect<A, E, import("../testing/runServiceTest.ts").Services>,
	data = join(dir, "data"),
) => {
	const tools: (TaskInvoke | undefined)[] = [];
	const base = makeReplayAdapter({
		...commandWithApproval,
		turns: [commandWithApproval.turns[0] ?? [], ...Array.from({ length: 8 }, (_, i) => reply(`ack ${i}`))],
	});
	const codex: AgentAdapter = {
		...base,
		capabilities: { ...base.capabilities, modes: [...base.capabilities.modes, "readOnly"] },
		startSession(input) {
			tools.push(input.taskInvoke);
			return base.startSession(input);
		},
	};
	return withServices(
		data,
		testAgentServices({ codex, claude: makeReplayAdapter({ ...commandWithApproval, kind: "claude" }) }),
	)(
		Effect.gen(function* () {
			const projects = yield* ProjectService;
			const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
			yield* projects.setTrust(project.id, true);
			const ws = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
			const sessions = yield* SessionService;
			const lead = yield* sessions.create({ workspaceId: ws.id, agent: "codex", model: "replay", effort: null });
			yield* sessions.sendMessage(lead.id, "delegate", [], false);
			const invoke = tools[0];
			if (!invoke) return yield* Effect.die("Lead has no task tools");
			return yield* body({ lead: lead.id, workspaceId: ws.id, invoke, tools });
		}),
	);
};
const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (a: A) => boolean, timeout = "5 seconds" as const) =>
	read.pipe(Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: done }), Effect.timeout(timeout));
const delegate = (invoke: TaskInvoke, requestId: string) =>
	callTask(invoke, "delegate_task", { requestId, role: "research", prompt: `read ${requestId}` }).pipe(
		Effect.map((r) => {
			if (!r.success) throw Error(r.text);
			return (JSON.parse(r.text) as { taskId: string }).taskId;
		}),
	);
// Answers the child's recorded approval so its only turn completes with the recorded reply.
const finishChild = (taskId: string) =>
	Effect.gen(function* () {
		const tasks = yield* Orchestrator;
		const store = yield* makeTaskStore;
		const child = yield* until(store.get(taskId), (t) => t.status === "awaitingApproval" && !!t.sessionId);
		if (!child.sessionId) return yield* Effect.die("Child has no session");
		yield* (yield* SessionService).respondToApproval(child.sessionId, "0", "allowOnce");
		return yield* until(
			tasks.list(child.workspaceId).pipe(Effect.map((rows) => rows.find((r) => r.id === taskId))),
			(t) => t?.status === "completed",
		);
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto));

test(
	"results for a stopped lead are retained and readable",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const childId = yield* delegate(invoke, "one");
					const lead = (yield* store.list(workspaceId)).find((t) => t.conversation);
					if (!lead) return yield* Effect.die("No lead task");
					// The lead ends while its child still runs, as after an interrupted lead turn.
					yield* store.save(lead, { status: "interrupted" });
					yield* finishChild(childId);
					const rows = yield* store.inbox(lead.id);
					expect(rows.map((r) => [r.sender, r.status])).toEqual([[childId, "retained"]]);
					expect(rows[0]?.completionId).toStartWith(`${childId}:1:`);
					const read = yield* callTask(invoke, "task_result", { taskId: childId });
					expect(read.success).toBe(true);
					expect(yield* store.inbox(lead.id)).toEqual([]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	20000,
);
