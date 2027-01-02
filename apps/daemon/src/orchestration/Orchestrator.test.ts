import {
	AgentProcessError,
	AgentProtocolError,
	type AgentAdapter,
	type AgentAuthStatus,
} from "../agents/AgentAdapter.ts";
import { DateTime, Deferred, Effect, Fiber, FileSystem, Metric, Schedule, Schema } from "effect";
import { makeReplayAdapter, type ReplayControl } from "../agents/replay/ReplayAdapter.ts";
import { commandWithApproval, testAgentServices } from "../testing/testAgentServices.ts";
import { runInTempDir, withServices } from "../testing/runServiceTest.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { saveDatabaseImage } from "../testing/saveDatabaseImage.ts";
import { callTask, type TaskInvoke } from "../agents/TaskTools.ts";
import { agentSession, taskEffect } from "../database/schema.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import type { AgentEvent } from "@repo/contracts/AgentEvent";
import { waitingFor } from "@repo/contracts/TaskRpcs";
import { Orchestrator } from "./Orchestrator.ts";
import { eq, inArray, sql } from "drizzle-orm";
import { makeTaskStore } from "./TaskStore.ts";
import { SecureRandom } from "effect/crypto";
import { runGit } from "../git/runGit.ts";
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
					const queueWaits = Metric.snapshot.pipe(
						Effect.map(
							(metrics) =>
								metrics.filter(
									({ id, attributes }) => id === "octopus.task.queue_wait" && attributes?.agent === "codex",
								)[0],
						),
						Effect.map((metric) => (metric?.type === "Histogram" ? metric.state.count : 0)),
					);
					const waitsBefore = yield* queueWaits;
					const id = yield* tasks.control(original.id, "handoff", body, "copy");
					expect(yield* tasks.control(original.id, "handoff", body, "copy")).toBe(id);
					const row = yield* store
						.get(id)
						.pipe(
							Effect.repeat({ schedule: Schedule.spaced("30 millis"), until: (r) => !!r.executionWorkspaceId }),
							Effect.timeout("5 seconds"),
						);
					expect(yield* queueWaits).toBe(waitsBefore + 1);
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
	git = true,
	claude: AgentAdapter = makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
	childShutdown?: Effect.Effect<void>,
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
			return childShutdown && tools.length === 2
				? Effect.addFinalizer(() => childShutdown).pipe(Effect.andThen(base.startSession(input)))
				: base.startSession(input);
		},
	};
	return withServices(
		data,
		testAgentServices({ codex, claude }),
	)(
		Effect.gen(function* () {
			const projects = yield* ProjectService;
			const folder = join(dir, "folder");
			if (!git) yield* (yield* FileSystem.FileSystem).makeDirectory(folder);
			const project = git
				? yield* projects.add(yield* makeTestRepository(join(dir, "repo")))
				: yield* projects.add(folder, false, true);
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
const delegate = (
	invoke: TaskInvoke,
	requestId: string,
	extra: {
		dependsOn?: string[];
		coordinate?: boolean;
		isolation?: "isolated";
		effort?: string;
		agent?: "claude" | "codex";
		model?: string;
	} = {},
) =>
	callTask(invoke, "delegate_task", { requestId, role: "research", prompt: `read ${requestId}`, ...extra }).pipe(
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
	"lead retry waits for shutdown, keeps files and reports only failed dependents once",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const stopping = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				yield* delegationHarness(
					dir,
					({ invoke }) =>
						Effect.gen(function* () {
							const store = yield* makeTaskStore;
							const fs = yield* FileSystem.FileSystem;
							const taskId = yield* delegate(invoke, "worker", { isolation: "isolated", effort: "high" });
							const old = yield* until(store.get(taskId), (t) => t.status === "awaitingApproval");
							const { path } = yield* (yield* WorkspaceService).get(old.executionWorkspaceId ?? "");
							yield* fs.writeFileString(join(path, "progress"), "partial");
							const dependent = yield* delegate(invoke, "blocked", { dependsOn: [taskId] });
							const stop = callTask(invoke, "task_cancel", { taskId, requestId: "stop" });
							expect((yield* stop).success).toBe(true);
							yield* Deferred.await(stopping).pipe(Effect.timeout("5 seconds"));
							yield* until(store.get(dependent), (t) => t.status === "failed");
							const args = { taskId, requestId: "again", text: "Continue from progress" };
							const response = yield* callTask(invoke, "task_retry", args);
							expect(response.success).toBe(true);
							expect(JSON.parse(response.text)).toEqual({ taskId, status: "queued", failedDependents: [dependent] });
							// A different checkout starts while this one is held by the old session.
							const other = yield* delegate(invoke, "other");
							yield* until(store.get(other), (t) => t.status === "awaitingApproval");
							expect((yield* store.get(taskId)).status).toBe("queued");
							yield* Deferred.succeed(release, undefined);
							const next = yield* until(store.get(taskId), (t) => t.status === "awaitingApproval");
							expect(next.attempt).toBe(old.attempt + 1);
							expect(next.sessionId).not.toBe(old.sessionId);
							expect((yield* stop).success).toBe(true);
							expect((yield* store.get(taskId)).status).toBe("awaitingApproval");
							expect(next.executionWorkspaceId).toBe(old.executionWorkspaceId);
							expect([
								next.agent,
								next.providerInstanceId,
								next.providerAuthEpoch,
								next.billing,
								next.model,
								next.effort,
							]).toEqual([
								old.agent,
								old.providerInstanceId,
								old.providerAuthEpoch,
								old.billing,
								old.model,
								old.effort,
							]);
							expect(yield* fs.readFileString(join(path, "progress"))).toBe("partial");
							const history = yield* (yield* SessionService).history(next.sessionId ?? "", null, 100);
							expect(history.some(({ event }) => event.type === "user.message" && event.text.includes(args.text))).toBe(
								true,
							);
							expect((yield* store.get(dependent)).status).toBe("failed");
							expect(
								(yield* callTask(invoke, "task_retry", { taskId: dependent, requestId: "retry-dependent" })).success,
							).toBe(true);
							expect((yield* store.get(dependent)).status).toBe("queued");
							yield* (yield* Orchestrator).control(taskId, "cancel", "");
							expect(yield* callTask(invoke, "task_retry", args)).toEqual(response);
							expect((yield* callTask(invoke, "task_retry", { taskId, requestId: "after-user" })).success).toBe(false);
							expect((yield* store.get(taskId)).status).toBe("cancelled");
							expect(yield* (yield* Orchestrator).control(taskId, "retry", "")).toBe("Queued.");
							yield* until(store.get(taskId), (t) => t.status === "awaitingApproval" && t.attempt === 3);
						}).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(SecureRandom.layerWebCrypto)),
					undefined,
					true,
					undefined,
					Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(release))),
				);
			}),
		),
	30000,
);

test(
	"lead retries an interrupted helper but a user stop through its parent stays in force",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, lead, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const sessions = yield* SessionService;
					const taskId = yield* delegate(invoke, "helper");
					const task = yield* until(store.get(taskId), (t) => t.status === "awaitingApproval");
					yield* sessions.interrupt(task.sessionId ?? "");
					yield* until(store.get(taskId), (t) => t.status === "interrupted");
					expect((yield* callTask(invoke, "task_retry", { taskId, requestId: "retry" })).success).toBe(true);
					yield* until(store.get(taskId), (t) => t.status === "awaitingApproval" && t.attempt === 2);
					yield* (yield* Orchestrator).control(task.parentId ?? "", "cancel", "");
					expect((yield* store.get(taskId)).cancelledBySessionId).toBeNull();
					// Resume the same conversation so the tool reaches the ownership and cancellation checks.
					yield* until(sessions.findSession(workspaceId, lead), (s) => s?.status === "interrupted");
					yield* sessions.sendMessage(lead, "continue", [], false);
					yield* until(sessions.findSession(workspaceId, lead), (s) => s?.status === "awaitingApproval");
					const denied = yield* callTask(invoke, "task_retry", { taskId, requestId: "retry-again" });
					expect(denied.success).toBe(false);
					expect(denied.text).toContain("Only the user");
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

test(
	"lead stop protects a nested user task and cancels two levels of helpers including queued work",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, tools }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const tasks = yield* Orchestrator;
					const coordinator = Effect.fnUntraced(function* (parent: TaskInvoke, key: string, index: number) {
						const id = yield* delegate(parent, key, { coordinate: true });
						yield* until(store.get(id), (t) => t.status === "awaitingApproval");
						const child = tools[index];
						if (!child) return yield* Effect.die("Missing coordinator");
						return { id, child };
					});
					const one = yield* coordinator(invoke, "one", 1);
					const two = yield* coordinator(one.child, "two", 2);
					const three = yield* delegate(two.child, "three");
					yield* until(store.get(three), (t) => t.status === "awaitingApproval");
					const waiting = yield* delegate(two.child, "waiting", { dependsOn: [three] });
					const manual = yield* tasks.control(
						two.id,
						"delegate",
						JSON.stringify({ agent: "codex", model: "replay", prompt: "Keep this running", isolated: false }),
					);
					const stop = callTask(invoke, "task_cancel", { taskId: one.id });
					const refused = yield* stop;
					expect(refused.success).toBe(false);
					expect(refused.text).toContain(manual);
					expect(refused.text).toContain("Keep this running");
					expect((yield* store.get(three)).status).toBe("awaitingApproval");
					yield* tasks.control(manual, "cancel", "");
					// What the user's task delegated stays the user's after that task ended.
					const { id: usersHelper } = yield* store.create(
						{
							workspaceId: (yield* store.get(manual)).workspaceId,
							agent: "codex",
							model: "replay",
							prompt: "The user's helper",
							parentId: manual,
							dependsOn: [three],
							isolated: false,
							checkpoint: null,
						},
						"session-of-the-users-task",
					);
					expect((yield* stop).text).toContain(usersHelper);
					yield* tasks.control(usersHelper, "cancel", "");
					// A stop that fails halfway, here at the last task it writes, must not leave some of them stopped.
					const database = yield* LocalDatabase;
					yield* database.query((db) =>
						db.run(
							sql.raw(
								`create trigger blockStop before update on task when new.status = 'cancelled' and new.id = '${one.id}' begin select raise(abort, 'stop here'); end`,
							),
						),
					);
					expect((yield* stop).success).toBe(false);
					expect((yield* store.get(three)).status).toBe("awaitingApproval");
					expect((yield* store.get(waiting)).status).toBe("queued");
					yield* database.query((db) => db.run(sql.raw("drop trigger blockStop")));
					expect((yield* stop).success).toBe(true);
					expect((yield* store.inbox(two.id)).map((d) => d.status)).toEqual(["retained", "retained"]);
					for (const id of [one.id, two.id, three, waiting]) expect((yield* store.get(id)).status).toBe("cancelled");
					expect((yield* store.get(waiting)).attempt).toBe(0);
					expect(
						(yield* callTask(two.child, "delegate_task", { requestId: "late", role: "research", prompt: "late" }))
							.success,
					).toBe(false);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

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

const leadTask = (workspaceId: string) =>
	makeTaskStore.pipe(
		Effect.flatMap((store) => store.list(workspaceId)),
		Effect.map((rows) => rows.find((t) => t.conversation)),
		Effect.flatMap((row) => (row ? Effect.succeed(row) : Effect.die("No lead task"))),
		Effect.provide(SecureRandom.layerWebCrypto),
	);
const leadMessages = (lead: string) =>
	SessionService.pipe(
		Effect.flatMap((sessions) => sessions.history(lead, null, 200)),
		Effect.map((rows) => rows.flatMap(({ event }) => (event.type === "user.message" ? [event.text] : []))),
	);

test(
	"three children finishing while the lead is busy produce one wake",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, lead, workspaceId }) =>
				Effect.gen(function* () {
					const children = [yield* delegate(invoke, "a"), yield* delegate(invoke, "b"), yield* delegate(invoke, "c")];
					for (const id of children) yield* finishChild(id);
					// The lead is still waiting at its own approval, so the results queue until its turn ends.
					yield* (yield* SessionService).respondToApproval(lead, "0", "allowOnce");
					const wakes = yield* until(leadMessages(lead), (texts) => texts.some((t) => t.includes("delivery ")));
					const wake = wakes.filter((t) => t.includes("delivery "));
					expect(wake).toHaveLength(1);
					for (const id of children) expect(wake[0]).toContain(id);
					const leadRow = yield* leadTask(workspaceId);
					const counts = (yield* (yield* Orchestrator).diagnostics(leadRow.id, null)).dispatches;
					expect(counts.filter((d) => d.kind === "result")).toEqual([
						{ attempt: 1, kind: "result", status: "sent", count: 3 },
					]);
				}),
			),
		),
	30000,
);

test(
	"restart resolves claimed wakes from the lead history without failing the lead",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const data = join(dir, "data");
				const leadId = yield* delegationHarness(
					dir,
					({ invoke, lead, workspaceId }) =>
						Effect.gen(function* () {
							const store = yield* makeTaskStore;
							const child = yield* delegate(invoke, "a");
							// The lead's turn ends while the child keeps working, so the lead waits idle.
							yield* until(
								SessionService.pipe(Effect.flatMap((s) => s.findSession(workspaceId, lead))),
								(s) => s?.status === "awaitingApproval",
							);
							yield* (yield* SessionService).respondToApproval(lead, "0", "allowOnce");
							const row = yield* until(leadTask(workspaceId), (t) => t.status === "running");
							// Two wakes were claimed when the daemon stopped. Only one reached the lead's session.
							yield* (yield* SessionService).sendMessage(lead, "Follow-up messages (delivery g-sent).", [], false);
							yield* until(
								SessionService.pipe(Effect.flatMap((s) => s.findSession(workspaceId, lead))),
								(s) => s?.status === "idle",
							);
							yield* store.save(
								yield* store.get(row.id),
								{},
								"updated",
								"",
								(
									[
										["claimed-sent", "g-sent"],
										["claimed-lost", "g-lost"],
									] as const
								).map(([id, generation]) => ({
									id,
									generation,
									taskId: row.id,
									attempt: row.attempt,
									kind: "result",
									sender: child,
									body: id,
									status: "dispatching",
									completionId: id,
									createdAt: row.updatedAt,
								})),
							);
							return row.id;
						}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
					data,
				);
				yield* withServices(data)(
					Effect.gen(function* () {
						const store = yield* makeTaskStore;
						const rows = yield* (yield* LocalDatabase).query((db) =>
							db
								.select({ id: taskEffect.id, status: taskEffect.status })
								.from(taskEffect)
								.where(inArray(taskEffect.id, ["claimed-sent", "claimed-lost"]))
								.orderBy(taskEffect.id),
						);
						expect(rows).toEqual([
							{ id: "claimed-lost", status: "uncertain" },
							{ id: "claimed-sent", status: "sent" },
						]);
						const lead = yield* store.get(leadId);
						expect(lead.result).not.toContain("Unconfirmed dispatch");
					}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
				);
			}),
		),
	30000,
);

test(
	"wait follows store changes while other delegations proceed",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
					const first = yield* delegate(invoke, "a");
					// Queued behind the first child, so the wait stays open until the dependency finishes.
					const second = yield* delegate(invoke, "b", { dependsOn: [first] });
					const wait = yield* callTask(invoke, "task_wait", { taskId: second, timeoutMs: 20000 }).pipe(
						Effect.forkChild,
					);
					// A third assignment is accepted while the wait is open.
					yield* delegate(invoke, "c");
					yield* finishChild(first);
					yield* until(store.get(second), (t) => t.status === "awaitingApproval");
					// The wait ends with the commit that changed the child, not on a polling timer.
					const done = yield* Fiber.join(wait).pipe(Effect.timeout("50 millis"));
					expect(JSON.parse(done.text)).toMatchObject({ taskId: second, status: "awaitingApproval", needsInput: true });
				}),
			),
		),
	30000,
);

test(
	"wait returns needsInput for a child awaiting approval",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke }) =>
				Effect.gen(function* () {
					const child = yield* delegate(invoke, "a");
					const done = yield* callTask(invoke, "task_wait", { taskId: child, timeoutMs: 20000 }).pipe(
						Effect.timeout("5 seconds"),
					);
					expect(JSON.parse(done.text)).toMatchObject({ taskId: child, status: "awaitingApproval", needsInput: true });
				}),
			),
		),
	30000,
);

test("uncertain deliveries are listed and resolved only once", () =>
	runInTempDir((dir) =>
		withServices(join(dir, "data"))(
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
				const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
				const store = yield* makeTaskStore;
				const tasks = yield* Orchestrator;
				const lead = yield* store.create({
					workspaceId: workspace.id,
					agent: "codex",
					model: "replay",
					isolated: false,
					parentId: null,
					dependsOn: [],
					checkpoint: null,
					prompt: "lead",
				});
				const row = (id: string, status: string) => ({
					id,
					taskId: lead.id,
					attempt: 0,
					kind: "result",
					sender: "child",
					body: id,
					status,
					completionId: id,
					generation: status === "uncertain" ? "g" : null,
					createdAt: lead.updatedAt,
				});
				yield* store.save(lead, {}, "updated", "", [row("u", "uncertain"), row("v", "uncertain"), row("p", "pending")]);
				expect((yield* tasks.inbox(lead.id)).map((d) => [d.id, d.status])).toEqual([
					["p", "pending"],
					["u", "uncertain"],
					["v", "uncertain"],
				]);
				yield* tasks.resolveDelivery("u", "resend");
				yield* tasks.resolveDelivery("v", "dismiss");
				expect(yield* Effect.isFailure(tasks.resolveDelivery("p", "dismiss"))).toBe(true);
				expect(yield* Effect.isFailure(tasks.resolveDelivery("u", "resend"))).toBe(true);
				expect((yield* tasks.inbox(lead.id)).map((d) => [d.id, d.status, d.generation])).toEqual([
					["p", "pending", null],
					["u", "pending", null],
				]);
				// A stopped lead has no next wake, so a resend would sit pending unseen. Only dismiss settles it.
				yield* store.save(yield* store.get(lead.id), { status: "interrupted" }, "interrupted", "", [
					row("w", "uncertain"),
				]);
				expect(yield* Effect.flip(tasks.resolveDelivery("w", "resend"))).toMatchObject({
					message: "The lead cannot receive a resend. Dismiss it or read the result.",
				});
				yield* tasks.resolveDelivery("w", "dismiss");
			}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
		),
	));

test(
	"an unfinished child keeps its undelivered results and reports uncertain ones",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const first = yield* delegate(invoke, "a");
					// Queued behind the first child, so it stays unfinished while the lead reads and waits.
					const second = yield* delegate(invoke, "b", { dependsOn: [first] });
					const lead = yield* leadTask(workspaceId);
					yield* store.save(
						lead,
						{},
						"updated",
						"",
						(["retained", "uncertain"] as const).map((status) => ({
							id: status,
							taskId: lead.id,
							attempt: lead.attempt,
							kind: "result",
							sender: second,
							body: status,
							status,
							completionId: status,
							generation: status === "uncertain" ? "g" : null,
							createdAt: lead.updatedAt,
						})),
					);
					const waited = yield* callTask(invoke, "task_wait", { taskId: second, timeoutMs: 300 });
					expect(JSON.parse(waited.text)).toMatchObject({ taskId: second, status: "queued" });
					yield* callTask(invoke, "task_result", { taskId: second });
					expect((yield* store.inbox(lead.id)).map((d) => [d.id, d.status])).toEqual([
						["retained", "retained"],
						["uncertain", "uncertain"],
					]);
					const status = yield* callTask(invoke, "task_status", { taskId: second });
					expect(JSON.parse(status.text)).toMatchObject({ taskId: second, uncertainDeliveries: 1 });
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

test(
	"reading a child returns its earlier unread answers and keeps what does not fit",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const child = yield* delegate(invoke, "a");
					yield* finishChild(child);
					const lead = yield* leadTask(workspaceId);
					// Answers from before a follow-up, which the lead has not read.
					yield* store.save(
						lead,
						{},
						"updated",
						"",
						["first", "second", "third"].map((id) => ({
							id,
							taskId: lead.id,
							attempt: lead.attempt,
							kind: "result",
							sender: child,
							body: id + "x".repeat(7000),
							status: "pending",
							completionId: id,
							createdAt: `2026-01-01T00:00:0${["first", "second", "third"].indexOf(id)}.000Z`,
						})),
					);
					const read = JSON.parse((yield* callTask(invoke, "task_result", { taskId: child })).text);
					expect(read.status).toBe("completed");
					expect(read.earlierResults.map((body: string) => body.replace(/x+$/, ""))).toEqual(["first", "second"]);
					expect(read.unreadResults).toBe(1);
					expect((yield* store.inbox(lead.id)).map((d) => d.id)).toEqual(["third"]);
					const again = JSON.parse((yield* callTask(invoke, "task_result", { taskId: child })).text);
					expect(again.earlierResults).toHaveLength(1);
					expect(yield* store.inbox(lead.id)).toEqual([]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

test(
	"restart with an unconfirmed child result does not pass the lead's earlier turn as its answer",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const data = join(dir, "data");
				const leadId = yield* delegationHarness(
					dir,
					({ invoke, lead, workspaceId }) =>
						Effect.gen(function* () {
							const store = yield* makeTaskStore;
							const child = yield* delegate(invoke, "a");
							yield* until(store.get(child), (t) => t.status === "awaitingApproval");
							yield* (yield* SessionService).respondToApproval(lead, "0", "allowOnce");
							yield* until(
								SessionService.pipe(Effect.flatMap((s) => s.findSession(workspaceId, lead))),
								(s) => s?.status === "idle",
							);
							// The child is done and its result was claimed when the daemon stopped.
							yield* store.save(yield* store.get(child), { status: "completed", result: "found it" });
							const row = yield* leadTask(workspaceId);
							yield* store.save(row, { status: "running" }, "running", "", [
								{
									id: "lost-result",
									taskId: row.id,
									attempt: row.attempt,
									kind: "result",
									sender: child,
									body: "found it",
									status: "dispatching",
									completionId: "lost-result",
									generation: "g-lost",
									createdAt: row.updatedAt,
								},
							]);
							return row.id;
						}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
					data,
				);
				yield* withServices(data)(
					Effect.gen(function* () {
						const store = yield* makeTaskStore;
						const lead = yield* until(store.get(leadId), (t) => t.status !== "running");
						expect(lead.status).toBe("interrupted");
						expect(lead.result).toContain("child result");
						expect((yield* store.inbox(leadId)).map((d) => [d.id, d.status])).toEqual([["lost-result", "uncertain"]]);
					}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
				);
			}),
		),
	30000,
);

test(
	"a folder project delegates to shared readers and refuses work that needs Git",
	() =>
		runInTempDir((dir) =>
			delegationHarness(
				dir,
				({ invoke, workspaceId }) =>
					Effect.gen(function* () {
						const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
						const reader = yield* delegate(invoke, "reader");
						const child = yield* until(
							store.get(reader),
							(t) => t.status === "awaitingApproval" || t.status === "failed",
						);
						expect(child).toMatchObject({ status: "awaitingApproval", executionWorkspaceId: workspaceId });
						for (const [requestId, refused] of Object.entries({
							isolated: { role: "implementation" },
							snapshot: { role: "review", isolation: "snapshot" },
							claude: { role: "research", agent: "claude", model: "replay" },
						})) {
							const reply = yield* callTask(invoke, "delegate_task", { requestId, prompt: "work", ...refused });
							expect(reply.text).toContain("requires Git");
						}
						expect(yield* store.list(workspaceId)).toHaveLength(2);
						expect(yield* (yield* FileSystem.FileSystem).exists(join(dir, "folder", ".git"))).toBe(false);
					}),
				undefined,
				false,
			),
		),
	30000,
);

test(
	"delegation honors an exact account whose billing differs from the lead's",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
					const reply = yield* callTask(invoke, "delegate_task", {
						requestId: "metered",
						role: "research",
						prompt: "read",
						providerInstanceId: "codex:apiKey",
					});
					expect(reply).toMatchObject({ success: true });
					const child = yield* store.get(JSON.parse(reply.text).taskId);
					expect(child).toMatchObject({ providerInstanceId: "codex:apiKey", billing: "apiKey" });
				}),
			),
		),
	30000,
);

test.each([
	["pays per use", { status: "loggedIn", account: null, payPerUse: true } as const, false],
	["cannot be checked", { status: "unknown" } as const, false],
	["is a plan", { status: "loggedIn", account: null } as const, true],
])(
	"another agent whose sign-in %s is used only as the lead chose it",
	(_case, status, allowed) => {
		const claude: AgentAdapter = {
			...makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
			checkAuth: () => Effect.succeed(status),
		};
		return runInTempDir((dir) =>
			delegationHarness(
				dir,
				({ invoke }) =>
					Effect.gen(function* () {
						const ask = (requestId: string, extra: object) =>
							callTask(invoke, "delegate_task", {
								requestId,
								role: "research",
								prompt: "read",
								agent: "claude",
								model: "replay",
								...extra,
							});
						for (const [requestId, extra] of [
							["implicit", {}],
							["default", { providerInstanceId: "claude:default" }],
						] as const) {
							const reply = yield* ask(requestId, extra);
							expect(reply.success).toBe(allowed);
							if (!allowed) expect(reply.text).toContain("Select the metered provider instance explicitly");
						}
						expect(yield* ask("exact", { providerInstanceId: "claude:subscription" })).toMatchObject({ success: true });
					}),
				undefined,
				true,
				claude,
			),
		);
	},
	30000,
);

test.each([
	["another plan", { status: "loggedIn", account: null } as const, true],
	["an account that pays per use", { status: "loggedIn", account: null, payPerUse: true } as const, false],
	["nothing, as it is signed out", { status: "loggedOut" } as const, false],
])(
	"a lead retries a stopped helper only on a plan, after its account changed to %s",
	(_case, next, allowed) => {
		let status: AgentAuthStatus = { status: "loggedIn", account: null };
		const claude: AgentAdapter = {
			...makeReplayAdapter({ ...commandWithApproval, kind: "claude" }),
			checkAuth: () => Effect.sync(() => status),
		};
		return runInTempDir((dir) =>
			delegationHarness(
				dir,
				({ invoke }) =>
					Effect.gen(function* () {
						const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
						const id = yield* delegate(invoke, "helper", { agent: "claude", model: "replay" });
						yield* until(store.get(id), (t) => t.status === "awaitingApproval");
						yield* callTask(invoke, "task_cancel", { taskId: id });
						status = next;
						yield* (yield* SessionService).registry.rotate("claude", "subscription");
						const retry = yield* callTask(invoke, "task_retry", { taskId: id, requestId: "again" });
						expect(retry.success).toBe(allowed);
						if (!allowed) {
							expect(retry.text).toContain("may pay per use");
							if (next.status === "loggedOut") return;
							// The user may still retry it.
							yield* (yield* Orchestrator).control(id, "retry", "");
						}
						const retried = yield* until(
							store.get(id),
							(t) => t.attempt > 1 && ["awaitingApproval", "failed"].includes(t.status),
						);
						expect(retried).toMatchObject({ status: "awaitingApproval", providerAuthEpoch: 1 });
					}),
				undefined,
				true,
				claude,
			),
		);
	},
	30000,
);

test(
	"restart with an unconfirmed follow-up lists it and does not report the worker's earlier answer",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const data = join(dir, "data");
				const childId = yield* delegationHarness(
					dir,
					({ invoke }) =>
						Effect.gen(function* () {
							const store = yield* makeTaskStore;
							const id = yield* delegate(invoke, "a");
							yield* finishChild(id);
							// The daemon stops after claiming the follow-up, before the worker's session records it.
							const child = yield* store.get(id);
							yield* store.save(child, { status: "running", result: "" }, "message", "", [
								{
									id: "lost-message",
									taskId: id,
									attempt: child.attempt,
									kind: "message",
									sender: child.parentId,
									body: "Also check the tests",
									status: "dispatching",
									generation: "g-lost",
									createdAt: child.updatedAt,
								},
							]);
							return id;
						}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
					data,
				);
				yield* withServices(data)(
					Effect.gen(function* () {
						const store = yield* makeTaskStore;
						const tasks = yield* Orchestrator;
						const child = yield* until(store.get(childId), (t) => t.status !== "running");
						expect(child.status).toBe("interrupted");
						expect(child.result).toContain("follow-up");
						expect((yield* tasks.inbox(childId)).map((d) => [d.id, d.kind, d.status])).toEqual([
							["lost-message", "message", "uncertain"],
						]);
						yield* tasks.resolveDelivery("lost-message", "dismiss");
						expect(yield* tasks.inbox(childId)).toEqual([]);
					}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
				);
			}),
		),
	30000,
);

test(
	"a follow-up marked sent that the worker's chat never stored is uncertain after a crash",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const data = join(dir, "data");
				const image = join(dir, "image");
				const hold = join(dir, "hold");
				yield* fs.makeDirectory(image);
				const childId = yield* delegationHarness(
					dir,
					({ invoke, workspaceId }) =>
						Effect.gen(function* () {
							const store = yield* makeTaskStore;
							const { path } = yield* (yield* WorkspaceService).get(workspaceId);
							const id = yield* delegate(invoke, "a");
							yield* finishChild(id);
							// A worker's message is stored after its checkpoint. Git holds that checkpoint here, as a slow one would.
							const hook = join(path, ".git", "hooks", "reference-transaction");
							yield* fs.makeDirectory(join(path, ".git", "hooks"), { recursive: true });
							yield* fs.writeFileString(hook, `#!/bin/sh\nwhile [ -e '${hold}' ]; do sleep 0.05; done\n`, {
								mode: 0o755,
							});
							yield* fs.writeFileString(hold, "");
							const message = { taskId: id, requestId: "more", text: "Also check the tests" };
							expect((yield* callTask(invoke, "task_message", message)).success).toBe(true);
							yield* until(store.diagnostics(id, null), ({ dispatches }) =>
								dispatches.some((d) => d.kind === "message" && d.status === "sent"),
							);
							saveDatabaseImage(data, image);
							return id;
						}).pipe(Effect.ensuring(Effect.ignore(fs.remove(hold))), Effect.provide(SecureRandom.layerWebCrypto)),
					data,
				);
				yield* withServices(image)(
					Effect.gen(function* () {
						const store = yield* makeTaskStore;
						const child = yield* until(store.get(childId), (t) => t.status !== "running");
						const messages = Effect.map(
							(yield* SessionService).history(child.sessionId ?? "", null, 100),
							(rows) => rows.filter(({ event }) => event.type === "user.message").length,
						);
						expect((yield* store.inbox(childId)).map((d) => [d.kind, d.status])).toEqual([["message", "uncertain"]]);
						expect(child).toMatchObject({ status: "interrupted", result: expect.stringContaining("follow-up") });
						expect(yield* messages).toBe(1);
					}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
				);
			}),
		),
	30000,
);

const snapshotRefs = (path: string) =>
	runGit(path, ["for-each-ref", "--format=%(refname)", "refs/octopus/checkpoints"]).pipe(
		Effect.map((out) => out.split("\n").filter((name) => name.includes("/snapshots/"))),
	);

test(
	"a queued snapshot reviewer sees the files as they were when the lead delegated",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, lead, workspaceId }) =>
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const store = yield* makeTaskStore;
					const workspaces = yield* WorkspaceService;
					const { path } = yield* workspaces.get(workspaceId);
					yield* fs.writeFileString(join(path, "README.md"), "draft\n");
					yield* fs.writeFileString(join(path, "notes.txt"), "named\n");
					yield* fs.writeFileString(join(path, ".env"), "SECRET=1\n");
					const first = yield* delegate(invoke, "a");
					const request = {
						requestId: "review",
						role: "review",
						prompt: "review the draft",
						isolation: "snapshot",
						include: ["notes.txt"],
						dependsOn: [first],
					};
					// A retry that overlaps the first request and one after it both get the same child.
					const [sent, racing] = yield* Effect.all(
						[callTask(invoke, "delegate_task", request), callTask(invoke, "delegate_task", request)],
						{ concurrency: "unbounded" },
					);
					const reply = JSON.parse(sent.text);
					expect(reply).toEqual({
						taskId: expect.any(String),
						notIncluded: { untracked: [".env"], untrackedCount: 1, submodules: [] },
					});
					expect(racing).toEqual(sent);
					yield* fs.writeFileString(join(path, "README.md"), "edited after delegating\n");
					expect(yield* callTask(invoke, "delegate_task", request)).toEqual(sent);
					expect(yield* snapshotRefs(path)).toHaveLength(1);
					expect((yield* store.list(workspaceId)).filter((t) => t.role === "review")).toHaveLength(1);

					yield* finishChild(first);
					const child = yield* until(store.get(reply.taskId), (t) => !!t.executionWorkspaceId);
					const checkout = yield* workspaces.get(child.executionWorkspaceId ?? "");
					expect(checkout.branch).toStartWith("checkpoint-");
					expect(yield* runGit(checkout.path, ["rev-parse", "HEAD"])).toBe(child.snapshot?.commit ?? "");
					expect(yield* fs.readFileString(join(checkout.path, "README.md"))).toBe("draft\n");
					expect(yield* fs.readFileString(join(checkout.path, "notes.txt"))).toBe("named\n");
					expect(yield* fs.exists(join(checkout.path, ".env"))).toBe(false);
					yield* finishChild(child.id);
					yield* (yield* SessionService).stop(lead);
					expect(yield* (yield* Orchestrator).control(child.id, "conflicts", "")).toContain("Checkpoint branches");
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

test(
	"snapshots are refused for implementers, separate sources and includes without one",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const { path } = yield* (yield* WorkspaceService).get(workspaceId);
					const source = yield* delegate(invoke, "a");
					yield* finishChild(source);
					for (const [extra, reason] of [
						[{ role: "implementation", isolation: "snapshot" }, "research and review only"],
						[{ role: "review", isolation: "snapshot", sourceTaskId: source }, "sourceTaskId"],
						[{ role: "review", include: ["notes.txt"] }, "isolation snapshot"],
						[{ role: "review", isolation: "snapshot", include: ["missing.txt"] }, "does not exist"],
					] as const) {
						const result = yield* callTask(invoke, "delegate_task", {
							requestId: "refused",
							prompt: "check",
							...extra,
						});
						expect(result.success).toBe(false);
						expect(result.text).toContain(reason);
					}
					expect(yield* snapshotRefs(path)).toEqual([]);
					expect((yield* (yield* Orchestrator).list(workspaceId)).map((t) => t.id).sort()).toEqual(
						[source, (yield* leadTask(workspaceId)).id].sort(),
					);
				}),
			),
		),
	30000,
);

test(
	"an isolated child of a dirty checkout reports the files it will not see",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const { path } = yield* (yield* WorkspaceService).get(workspaceId);
					const isolated = (requestId: string) =>
						callTask(invoke, "delegate_task", { requestId, role: "implementation", prompt: "build" });
					expect(Object.keys(JSON.parse((yield* isolated("clean")).text))).toEqual(["taskId"]);
					yield* fs.writeFileString(join(path, "README.md"), "draft\n");
					yield* fs.writeFileString(join(path, "new file.txt"), "");
					const dirty = yield* isolated("dirty");
					expect(JSON.parse(dirty.text).notIncluded).toEqual({
						changed: ["README.md", "new file.txt"],
						changedCount: 2,
					});
					expect(yield* isolated("dirty")).toEqual(dirty);
				}),
			),
		),
	30000,
);

for (const nested of [false, true])
	test(
		`capturing rechecks the stopped ${nested ? "helper" : "conversation"} before creating the child`,
		() =>
			runInTempDir((dir) =>
				delegationHarness(dir, ({ invoke, lead, workspaceId, tools }) =>
					Effect.gen(function* () {
						const helper = nested ? yield* delegate(invoke, "helper", { coordinate: true }) : undefined;
						if (helper)
							yield* until((yield* Orchestrator).list(workspaceId), (rows) =>
								rows.some((t) => t.id === helper && t.status === "awaitingApproval"),
							);
						const caller = helper ? tools[1] : invoke;
						if (!caller) return yield* Effect.die("Missing lead");
						if (helper) yield* delegate(caller, "already-running");
						const fs = yield* FileSystem.FileSystem;
						const { path } = yield* (yield* WorkspaceService).get(workspaceId);
						// Git waits in this filter while it reads the file, until the test opens the gate.
						const reading = join(dir, "reading");
						const gate = join(dir, "gate");
						yield* fs.writeFileString(join(path, ".gitattributes"), "slow.txt filter=slow\n");
						yield* fs.writeFileString(join(path, "slow.txt"), "one\n");
						yield* runGit(path, ["add", "."]);
						yield* runGit(path, ["commit", "-m", "slow"]);
						yield* fs.writeFileString(join(path, "slow.txt"), "changed\n");
						yield* runGit(path, [
							"config",
							"filter.slow.clean",
							`touch '${reading}'; while [ ! -e '${gate}' ]; do sleep 0.02; done; cat`,
						]);
						const pending = yield* callTask(caller, "delegate_task", {
							requestId: "slow",
							role: "review",
							prompt: "review",
							isolation: "snapshot",
						}).pipe(Effect.forkChild);
						yield* until(fs.exists(reading), (there) => there);
						const listed = yield* callTask(caller, "task_list", {}).pipe(Effect.timeout("2 seconds"));
						expect(JSON.parse(listed.text)).toHaveLength(helper ? 1 : 0);
						if (helper) yield* callTask(invoke, "task_cancel", { taskId: helper });
						else yield* (yield* SessionService).stop(lead);
						yield* fs.writeFileString(gate, "");
						const refused = yield* Fiber.join(pending);
						expect(refused.success).toBe(false);
						expect(refused.text).toContain(helper ? "Inactive lead" : "Inactive conversation");
						expect(refused.text).toContain('"code":"stale","retryable":false');
						expect((yield* (yield* Orchestrator).list(workspaceId)).filter((t) => t.role === "review")).toEqual([]);
					}),
				),
			),
		30000,
	);

const coverageOf = (invoke: TaskInvoke, taskId: string) =>
	Effect.forEach(["task_status", "task_result", "task_wait"], (name) =>
		callTask(invoke, name, { taskId }).pipe(Effect.map((r) => JSON.parse(r.text).coverage as string | undefined)),
	).pipe(
		Effect.map((seen) => {
			expect(new Set(seen).size).toBe(1);
			return seen[0];
		}),
	);

test(
	"a review covers one commit, turns stale when the work moves and blocks integration until accepted or renewed",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, lead, workspaceId }) =>
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const store = yield* makeTaskStore;
					const tasks = yield* Orchestrator;
					const workspaces = yield* WorkspaceService;
					const target = yield* workspaces.get(workspaceId);
					const child = Effect.fnUntraced(function* (requestId: string, extra: object) {
						const sent = yield* callTask(invoke, "delegate_task", { requestId, prompt: requestId, ...extra });
						expect(sent.success).toBe(true);
						const id: string = JSON.parse(sent.text).taskId;
						yield* finishChild(id);
						return id;
					});
					const commit = Effect.fnUntraced(function* (id: string, text: string) {
						const { path } = yield* workspaces.get((yield* store.get(id)).executionWorkspaceId ?? "");
						yield* fs.writeFileString(join(path, `${id}.txt`), text);
						yield* runGit(path, ["add", "."]);
						yield* runGit(path, ["commit", "-m", text]);
						return yield* runGit(path, ["rev-parse", "HEAD"]);
					});
					expect((yield* callTask(invoke, "task_status", { taskId: "unknown" })).text).toBe("[]");
					const work = yield* child("work", { role: "implementation" });
					const plain = yield* child("plain", { role: "implementation" });
					const one = yield* commit(work, "one");
					yield* commit(plain, "plain");
					expect((yield* tasks.integration(work)).review).toBe(null);
					const review = yield* child("review", { role: "review", sourceTaskId: work });
					expect((yield* store.get(review)).startCommit).toBe(one);
					expect(yield* coverageOf(invoke, review)).toBe("current");
					expect((yield* tasks.integration(work)).review).toEqual({ state: "current", commit: one });

					const two = yield* commit(work, "two");
					expect(yield* coverageOf(invoke, review)).toBe("stale");
					const now = yield* tasks.integration(work);
					expect(now).toMatchObject({ source: two, review: { state: "stale", commit: one } });

					// A reopened review still covers only the commit it read.
					const reviewer = yield* store.get(review);
					yield* store.save(reviewer, { status: "running" });
					expect((yield* tasks.integration(work)).review).toEqual({ state: "stale", commit: one });
					yield* store.save(reviewer, { status: "completed" });

					yield* (yield* SessionService).stop(lead);
					const expected = { source: now.source, target: now.target };
					const integrate = tasks.control(work, "integrate", JSON.stringify({ expected }), "stale-review");
					const refused = yield* Effect.flip(integrate);
					expect(refused).toMatchObject({ code: "stale", retryable: false });
					// A repeated request reads the refusal from its receipt.
					expect(yield* Effect.flip(integrate)).toMatchObject({ code: "stale", message: refused.message });
					expect(refused.message).toContain("have not been reviewed");
					expect(yield* Effect.isFailure(tasks.control(work, "integrate", ""))).toBe(true);
					expect(yield* runGit(target.path, ["rev-parse", "HEAD"])).toBe(now.target);

					const again = yield* tasks.control(work, "review", "", "again");
					expect(yield* tasks.control(work, "review", "", "again")).toBe(again);
					yield* finishChild(again);
					expect(yield* store.get(again)).toMatchObject({ role: "review", prompt: "review", startCommit: two });
					expect((yield* tasks.integration(work)).review).toEqual({ state: "current", commit: two });
					yield* tasks.control(work, "integrate", JSON.stringify({ expected }));
					expect(yield* runGit(target.path, ["rev-parse", "HEAD"])).toBe(two);

					const three = yield* commit(work, "three");
					const accepted = { acceptStaleReview: true };
					expect(yield* Effect.isFailure(tasks.control(work, "integrate", JSON.stringify(accepted)))).toBe(true);
					const checked = yield* tasks.integration(work);
					const latest = { source: checked.source, target: checked.target };
					yield* tasks.control(work, "integrate", JSON.stringify({ ...accepted, expected: latest }));
					expect(yield* runGit(target.path, ["rev-parse", "HEAD"])).toBe(three);
					// Work nobody reviewed integrates as before.
					expect(yield* tasks.control(plain, "integrate", "")).toContain("Integrated");
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	60000,
);

test(
	"a snapshot review turns stale after a captured file changes and a shared review is live",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const { path } = yield* (yield* WorkspaceService).get(workspaceId);
					const write = (name: string, text: string) => fs.writeFileString(join(path, name), text);
					yield* write("README.md", "draft\n");
					yield* write("notes.txt", "named\n");
					const review = Effect.fnUntraced(function* (requestId: string, extra: object) {
						const sent = yield* callTask(invoke, "delegate_task", {
							requestId,
							role: "review",
							prompt: "review",
							...extra,
						});
						expect(sent.success).toBe(true);
						const id: string = JSON.parse(sent.text).taskId;
						yield* finishChild(id);
						return id;
					});
					const snapshot = yield* review("snapshot", { isolation: "snapshot", include: ["notes.txt"] });
					const shared = yield* review("shared", { isolation: "shared" });
					expect(yield* coverageOf(invoke, shared)).toBe("live");
					expect(yield* coverageOf(invoke, snapshot)).toBe("current");
					const status = yield* runGit(path, ["status", "--porcelain"]);
					yield* write("unrelated.txt", "not captured\n");
					expect(yield* coverageOf(invoke, snapshot)).toBe("current");
					yield* write("notes.txt", "edited\n");
					expect(yield* coverageOf(invoke, snapshot)).toBe("stale");
					yield* write("notes.txt", "named\n");
					expect(yield* coverageOf(invoke, snapshot)).toBe("current");
					yield* fs.remove(join(path, "notes.txt"));
					expect(yield* coverageOf(invoke, snapshot)).toBe("stale");
					yield* write("notes.txt", "named\n");
					yield* fs.remove(join(path, "unrelated.txt"));
					expect(yield* runGit(path, ["status", "--porcelain"])).toBe(status);
				}),
			),
		),
	60000,
);

test(
	"queued tasks say what they wait for, and a user's task under a running lead never waits forever",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ invoke, lead, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const tasks = yield* Orchestrator;
					const sessions = yield* SessionService;
					const first = yield* delegate(invoke, "first");
					const second = yield* delegate(invoke, "second", { dependsOn: [first] });
					const listed = JSON.parse((yield* callTask(invoke, "task_list", {})).text) as { taskId: string }[];
					expect(listed.find((row) => row.taskId === second)).toMatchObject({
						status: "queued",
						waitingFor: { reason: "tasks", taskIds: [first] },
					});
					// A task the user started, which the lead does not own, can hold the checkout a child needs.
					const mine = yield* tasks.create({
						workspaceId,
						agent: "codex",
						model: "replay",
						prompt: "mine",
						isolated: true,
						parentId: null,
						dependsOn: [],
						checkpoint: null,
					});
					const holder = yield* until(store.get(mine.id), (row) => row.status === "awaitingApproval");
					yield* store.save(yield* store.get(second), {
						dependsOn: [],
						// A writer, as shared readers never wait for a checkout.
						sharedRead: false,
						executionWorkspaceId: holder.executionWorkspaceId,
					});
					const again = JSON.parse((yield* callTask(invoke, "task_list", {})).text) as { taskId: string }[];
					expect(again.find((row) => row.taskId === second)).toMatchObject({
						waitingFor: { reason: "workspace", taskIds: [mine.id] },
					});
					yield* finishChild(mine.id);
					// Both share the lead's checkout, and one also names the lead as its dependency.
					const parent = yield* leadTask(workspaceId);
					const shared = { agent: "codex", model: "replay", prompt: "shared", isolated: false } as const;
					const under = yield* tasks.control(parent.id, "delegate", JSON.stringify(shared));
					const after = yield* tasks.create({
						...shared,
						workspaceId,
						parentId: parent.id,
						dependsOn: [parent.id],
						checkpoint: null,
					});
					const reason = Effect.fnUntraced(function* (id: string) {
						const rows = yield* store.list(workspaceId);
						const waiting = waitingFor(yield* store.get(id), rows);
						return waiting && waiting.kind !== "limit" && [waiting.kind, waiting.tasks.map((row) => row.id)];
					});
					expect(yield* reason(under)).toEqual(["workspace", [parent.id]]);
					expect(yield* reason(after.id)).toEqual(["tasks", [parent.id]]);

					yield* finishChild(first);
					yield* finishChild(second);
					yield* sessions.respondToApproval(lead, "0", "allowOnce");
					yield* finishChild(under);
					yield* finishChild(after.id);
					expect(yield* reason(after.id)).toBe(null);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

test(
	"cancelling during a burst stops those tasks for good and lets the others run",
	() =>
		runInTempDir((dir) =>
			delegationHarness(dir, ({ workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const tasks = yield* Orchestrator;
					const ids = yield* Effect.forEach(Array.from({ length: 12 }), (_, i) =>
						tasks
							.create({
								workspaceId,
								agent: "codex",
								model: "replay",
								prompt: `job ${i}`,
								isolated: true,
								parentId: null,
								dependsOn: [],
								checkpoint: null,
							})
							.pipe(Effect.map((row) => row.id)),
					);
					const stopped = ids.filter((_, i) => i % 2 === 1);
					yield* Effect.forEach(stopped, (id) => tasks.control(id, "cancel", "")).pipe(Effect.timeout("3 seconds"));
					const rows = yield* until(
						store.list(workspaceId).pipe(Effect.map((all) => all.filter((row) => ids.includes(row.id)))),
						(all) => all.filter((row) => row.status === "awaitingApproval").length === 6,
					);
					expect(rows.filter((row) => row.status === "cancelled").map((row) => row.id)).toEqual(stopped);
					yield* Effect.sleep("300 millis");
					for (const id of stopped) expect((yield* store.get(id)).status).toBe("cancelled");
					// Eight checkouts are made at once. A task cancelled while it waited behind them gets none.
					expect((yield* store.get(ids[11] ?? "")).executionWorkspaceId).toBe(null);
					const project = (yield* (yield* WorkspaceService).get(workspaceId)).projectId;
					expect((yield* (yield* WorkspaceService).list(project)).length).toBeLessThan(13);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			),
		),
	30000,
);

// A Claude helper whose first turn replays `opening`, then stays open until `gate` is opened. Each message after it
// gets the reply "corrected" in a turn of its own.
const steerableHelper = (steerTurn: ReplayControl["steerTurn"], opening: AgentEvent[] = []) => {
	const gate = Deferred.makeUnsafe<void>();
	const claude = makeReplayAdapter(
		{
			kind: "claude",
			nativeSessionId: "helper",
			turns: [
				[...opening, { type: "message.completed", itemId: "working", text: "working" }, ...reply("first")],
				reply("corrected"),
			],
		},
		{
			steerTurn,
			beforeEvent: (event) =>
				event.type === "message.completed" && event.text === "first" ? Deferred.await(gate) : Effect.void,
		},
	);
	return { claude, gate };
};
const delegateHelper = (invoke: TaskInvoke) =>
	callTask(invoke, "delegate_task", {
		requestId: "helper",
		role: "research",
		agent: "claude",
		model: "replay",
		prompt: "read",
	}).pipe(Effect.map((r) => (JSON.parse(r.text) as { taskId: string }).taskId));
// The task runs as soon as its prompt is sent, the turn only once the agent works on it.
const helperAtWork = (taskId: string) =>
	Effect.gen(function* () {
		const store = yield* makeTaskStore;
		const child = yield* until(store.get(taskId), (t) => t.status === "running" && !!t.sessionId);
		yield* until((yield* SessionService).history(child.sessionId ?? "", null, 100), (rows) =>
			rows.some(({ event }) => event.type === "message.completed"),
		);
		return child;
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto));
const redirect = (invoke: TaskInvoke, taskId: string, requestId = "redirect") =>
	callTask(invoke, "task_redirect", { taskId, text: "Use the new API", requestId }).pipe(
		Effect.map((r) => (r.success ? JSON.parse(r.text) : r.text)),
	);
const redirectsIn = (sessionId: string | null) =>
	leadMessages(sessionId ?? "").pipe(Effect.map((texts) => texts.filter((text) => text.includes("Use the new API"))));
const deliveryRows = (taskId: string) =>
	LocalDatabase.pipe(
		Effect.flatMap((database) =>
			database.query((db) =>
				db
					.select({ kind: taskEffect.kind, status: taskEffect.status })
					.from(taskEffect)
					.where(inArray(taskEffect.taskId, [taskId])),
			),
		),
		Effect.map((rows) => rows.filter((row) => row.kind === "redirect").map((row) => row.status)),
	);

test("a redirect reaches a helper's running turn once", () => {
	const taken: string[] = [];
	const helper = steerableHelper((message) =>
		Effect.sync(() => {
			taken.push(message.text);
			return true;
		}),
	);
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const taskId = yield* delegateHelper(invoke);
					const child = yield* helperAtWork(taskId);
					const sent = yield* Effect.all([redirect(invoke, taskId), redirect(invoke, taskId)], {
						concurrency: "unbounded",
					});
					expect(sent).toEqual([
						{ taskId, delivery: "steered" },
						{ taskId, delivery: "steered" },
					]);
					expect(taken).toHaveLength(1);
					expect(taken[0]).toContain("Use the new API");
					const tasks = yield* Orchestrator;
					expect(yield* tasks.control(taskId, "redirect", "Also check the docs", "user")).toBe("Sent.");
					expect(yield* tasks.control(taskId, "redirect", "Also check the docs", "user")).toBe("Sent.");
					expect(taken).toHaveLength(2);

					yield* Deferred.succeed(helper.gate, undefined);
					const done = yield* until(store.get(taskId), (t) => t.status === "completed");
					expect(done.result).toBe("first");
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "steered" });
					expect(yield* redirect(invoke, taskId, "late")).toContain("Only a working task");
					expect(yield* redirectsIn(child.sessionId)).toHaveLength(1);
					expect(yield* deliveryRows(taskId)).toEqual(["steered", "steered"]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			helper.claude,
		),
	);
}, 30000);

test("a redirect that loses the race with the turn's end gets its own turn before the task completes", () => {
	const arrived = Deferred.makeUnsafe<void>();
	const refuse = Deferred.makeUnsafe<void>();
	const helper = steerableHelper(() =>
		Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(refuse)), Effect.as(false)),
	);
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke, workspaceId }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const sessions = yield* SessionService;
					const taskId = yield* delegateHelper(invoke);
					const child = yield* helperAtWork(taskId);
					const sending = yield* redirect(invoke, taskId).pipe(Effect.forkChild);
					yield* Deferred.await(arrived);
					yield* Deferred.succeed(helper.gate, undefined);
					yield* until(
						sessions.findSession(child.executionWorkspaceId ?? "", child.sessionId ?? ""),
						(s) => s?.status === "idle",
					);
					// Other tools still answer while the send is open, and the ended turn does not complete the task.
					yield* delegate(invoke, "other").pipe(Effect.timeout("2 seconds"));
					yield* until(store.list(workspaceId), (rows) =>
						rows.some((t) => t.agent === "codex" && !t.conversation && t.status === "awaitingApproval"),
					);
					expect((yield* store.get(taskId)).status).toBe("running");
					yield* Deferred.succeed(refuse, undefined);
					expect(yield* Fiber.join(sending)).toEqual({ taskId, delivery: "queued" });
					const done = yield* until(store.get(taskId), (t) => t.status === "completed");
					expect(done.result).toBe("corrected");
					expect(yield* redirectsIn(child.sessionId)).toHaveLength(1);
					expect(yield* deliveryRows(taskId)).toEqual(["sent"]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			helper.claude,
		),
	);
}, 30000);

test("redirects during startup and during an approval wait, leave the approval open and then reach the turn", () => {
	const taken: string[] = [];
	const starting = Deferred.makeUnsafe<void>();
	const helper = steerableHelper(
		(message) =>
			Effect.sync(() => {
				taken.push(message.text);
				return true;
			}),
		(commandWithApproval.turns[0] ?? []).filter((event) => event.type === "approval.requested"),
	);
	const claude: AgentAdapter = {
		...helper.claude,
		startSession: (input) => Deferred.await(starting).pipe(Effect.andThen(helper.claude.startSession(input))),
	};
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const sessions = yield* SessionService;
					const tasks = yield* Orchestrator;
					const taskId = yield* delegateHelper(invoke);
					yield* until(store.get(taskId), (t) => t.status === "starting" && !!t.sessionId);
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "queued" });
					yield* Deferred.succeed(starting, undefined);
					const child = yield* until(store.get(taskId), (t) => t.status === "awaitingApproval");
					expect(yield* tasks.control(taskId, "redirect", "Also check the docs")).toBe("Queued.");
					yield* Effect.sleep("300 millis");
					expect(taken).toEqual([]);
					expect((yield* store.get(taskId)).status).toBe("awaitingApproval");
					yield* sessions.respondToApproval(child.sessionId ?? "", "0", "allowOnce");
					yield* until(
						Effect.sync(() => taken.length),
						(count) => count === 2,
					);
					expect(taken[0]).toContain("Use the new API");
					expect(taken[1]).toContain("Also check the docs");
					yield* Deferred.succeed(helper.gate, undefined);
					expect((yield* until(store.get(taskId), (t) => t.status === "completed")).result).toBe("first");
					expect(yield* redirectsIn(child.sessionId)).toHaveLength(1);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			claude,
		),
	);
}, 30000);

test("a redirect whose arrival is unknown is uncertain and never sent again by itself", () => {
	let attempts = 0;
	const helper = steerableHelper(() =>
		Effect.suspend(() => {
			attempts++;
			return Effect.fail(new AgentProcessError({ message: "No answer in time.", cause: null }));
		}),
	);
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const taskId = yield* delegateHelper(invoke);
					const child = yield* helperAtWork(taskId);
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "uncertain" });
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "uncertain" });
					yield* Deferred.succeed(helper.gate, undefined);
					const done = yield* until(store.get(taskId), (t) => t.status === "completed");
					// The lead must not take the answer as one that followed the redirect.
					expect(done.result).toStartWith("first\n\n[Octopus: a redirect may not have reached");
					expect(attempts).toBe(1);
					expect(yield* redirectsIn(child.sessionId)).toEqual([]);
					expect((yield* (yield* Orchestrator).inbox(taskId)).map((d) => [d.kind, d.status])).toEqual([
						["redirect", "uncertain"],
					]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			helper.claude,
		),
	);
}, 30000);

test("a redirect the agent refuses is asked once, then gets its own turn", () => {
	let attempts = 0;
	const helper = steerableHelper(() =>
		Effect.suspend(() => {
			attempts++;
			return Effect.fail(new AgentProtocolError({ message: "No.", cause: null }));
		}),
	);
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const taskId = yield* delegateHelper(invoke);
					yield* helperAtWork(taskId);
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "queued" });
					yield* Effect.sleep("1500 millis");
					expect(attempts).toBe(1);
					yield* Deferred.succeed(helper.gate, undefined);
					expect((yield* until(store.get(taskId), (t) => t.status === "completed")).result).toBe("corrected");
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "sent" });
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			helper.claude,
		),
	);
}, 30000);

test("a redirect the task never took is reported, and a chat in plan mode cannot direct a writer", () => {
	const helper = steerableHelper(() => Effect.succeed(false));
	return runInTempDir((dir) =>
		delegationHarness(
			dir,
			({ invoke, lead }) =>
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const sessions = yield* SessionService;
					const taskId = yield* delegateHelper(invoke);
					yield* helperAtWork(taskId);
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "queued" });
					expect((yield* callTask(invoke, "task_cancel", { taskId })).success).toBe(true);
					expect(yield* redirect(invoke, taskId)).toEqual({ taskId, delivery: "notSent" });

					yield* store.save(yield* store.get(taskId), { role: "implementation" });
					const database = yield* LocalDatabase;
					const setMode = (mode: "plan" | "ask") =>
						database.query((db) => db.update(agentSession).set({ mode }).where(eq(agentSession.id, lead)));
					yield* setMode("plan");
					const cannotEdit = "Read-only sessions cannot authorize edits";
					const text = "Edit it";
					expect((yield* callTask(invoke, "task_retry", { taskId, requestId: "planning" })).text).toContain(cannotEdit);
					// A message to a finished writer would start it again, and a redirect would steer a working one.
					for (const [name, status] of [
						["task_message", "completed"],
						["task_redirect", "running"],
					] as const) {
						yield* store.save(yield* store.get(taskId), { status });
						expect((yield* callTask(invoke, name, { taskId, requestId: name, text })).text).toContain(cannotEdit);
						yield* store.save(yield* store.get(taskId), { status: "cancelled" });
					}
					yield* setMode("ask");
					expect((yield* callTask(invoke, "task_retry", { taskId, requestId: "asking" })).success).toBe(true);
					expect(yield* sessions.findSession((yield* store.get(taskId)).workspaceId, lead)).toMatchObject({
						mode: "ask",
					});
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			undefined,
			undefined,
			helper.claude,
		),
	);
}, 30000);

test("a restart in the middle of a redirect reports it uncertain instead of sending it again", () => {
	const arrived = Deferred.makeUnsafe<void>();
	const helper = steerableHelper(() => Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Effect.never)));
	return runInTempDir((dir) =>
		Effect.gen(function* () {
			const data = join(dir, "data");
			const taskId = yield* delegationHarness(
				dir,
				({ invoke }) =>
					Effect.gen(function* () {
						const id = yield* delegateHelper(invoke);
						yield* helperAtWork(id);
						yield* redirect(invoke, id).pipe(Effect.forkChild);
						yield* Deferred.await(arrived);
						return id;
					}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
				data,
				undefined,
				helper.claude,
			);
			yield* withServices(data)(
				Effect.gen(function* () {
					const store = yield* makeTaskStore;
					const child = yield* until(store.get(taskId), (t) => t.status !== "running");
					expect(child.status).toBe("interrupted");
					expect(child.result).toContain("follow-up");
					expect(yield* deliveryRows(taskId)).toEqual(["uncertain"]);
					yield* Effect.sleep("300 millis");
					expect(yield* redirectsIn(child.sessionId)).toEqual([]);
				}).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
			);
		}),
	);
}, 30000);

const decodeToolReply = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const limitTurn = (resetsAt: string) => ({
	type: "turn.completed" as const,
	turnId: "limited",
	result: { status: "failed" as const, message: "limit", limit: { resetsAt } },
});
const limitedHelper = (resetsAt: string) =>
	makeReplayAdapter({
		kind: "claude",
		nativeSessionId: "limited",
		turns: [
			[
				{ type: "rateLimit.updated", window: "weekly", status: "rejected", usedPercent: 100, resetsAt },
				limitTurn(resetsAt),
			],
			// Waits for an approval, so a continued helper that nobody stopped stays visibly at work.
			...commandWithApproval.turns,
		],
	});

test(
	"a helper pauses once across restart, holds its messages and releases its dependent after continuing",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const data = join(dir, "data");
				const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
				const paused = yield* delegationHarness(
					dir,
					({ invoke, lead, workspaceId }) =>
						Effect.gen(function* () {
							const sessions = yield* SessionService;
							const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
							const taskId = yield* delegateHelper(invoke);
							const dependent = yield* delegate(invoke, "dependent", { dependsOn: [taskId] });
							const sibling = yield* delegate(invoke, "sibling");
							const child = yield* until(store.get(taskId), (t) => t.status === "paused");
							const info = { taskId, status: "paused", resetsAt, continueAtReset: false, uncertain: false };
							for (const name of ["task_wait", "task_status"]) {
								const read = yield* callTask(invoke, name, { taskId }).pipe(Effect.timeout("2 seconds"));
								expect(yield* decodeToolReply(read.text)).toMatchObject(info);
							}
							expect(yield* decodeToolReply((yield* callTask(invoke, "task_list", {})).text)).toContainEqual(
								expect.objectContaining(info),
							);
							yield* finishChild(sibling);
							expect((yield* store.get(dependent)).status).toBe("queued");
							yield* (yield* Orchestrator).control(taskId, "message", "check once more");
							yield* sessions.respondToApproval(lead, "0", "allowOnce");
							yield* until(sessions.history(lead, null, 100), (rows) =>
								rows.some(({ event }) => event.type === "message.completed" && event.text === "ack 0"),
							);
							yield* until(sessions.findSession(workspaceId, lead), (s) => s?.status === "idle");
							expect((yield* store.get(child.parentId ?? "")).status).toBe("running");
							return {
								lead,
								taskId,
								dependent,
								resetsAt,
								sessionId: child.sessionId ?? "",
								workspaceId: child.executionWorkspaceId ?? "",
							};
						}),
					data,
					true,
					limitedHelper(resetsAt),
				);
				const codex = makeReplayAdapter(commandWithApproval);
				yield* withServices(
					data,
					testAgentServices({
						claude: makeReplayAdapter({
							kind: "claude",
							nativeSessionId: "limited",
							turns: [[limitTurn(paused.resetsAt)], reply("continued"), reply("verified")],
						}),
						codex: {
							...codex,
							capabilities: { ...codex.capabilities, modes: [...codex.capabilities.modes, "readOnly"] },
						},
					}),
				)(
					Effect.gen(function* () {
						const sessions = yield* SessionService;
						const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
						const { lead, taskId, sessionId, dependent, workspaceId } = paused;
						expect((yield* store.get(taskId)).status).toBe("paused");
						expect((yield* store.get(dependent)).status).toBe("queued");
						const messages = (id: string) =>
							sessions
								.history(id, null, 100)
								.pipe(
									Effect.map((rows) =>
										rows.flatMap(({ event }) => (event.type === "user.message" ? [event.text] : [])),
									),
								);
						expect(yield* messages(sessionId)).toHaveLength(1);
						// The same limit again is a new pause, so the lead hears about that one too.
						const pause = sessions.findSession(workspaceId, sessionId).pipe(Effect.map((s) => s?.limitPause));
						const first = yield* pause;
						yield* sessions.continueAfterLimit(sessionId);
						yield* until(pause, (p) => p?.state === "waiting" && p.since !== first?.since);
						yield* until(store.get(taskId), (t) => t.status === "paused");
						yield* sessions.continueAfterLimit(sessionId);
						const done = yield* until(store.get(taskId), (t) => t.status === "completed");
						expect(done.result).toBe("verified");
						expect((yield* messages(sessionId)).slice(1)).toEqual([
							expect.stringContaining("usage limit has reset"),
							expect.stringContaining("usage limit has reset"),
							expect.stringContaining("check once more"),
						]);
						yield* until(store.get(dependent), (t) => t.status === "awaitingApproval");
						expect((yield* messages(lead)).join("").split(resetsAt)).toHaveLength(3);
					}),
				);
			}),
		),
	30000,
);

test(
	"a rejected account waits through restart while another starts and cancelling clears the chat pause",
	() =>
		runInTempDir((dir) =>
			Effect.gen(function* () {
				const data = join(dir, "data");
				const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { milliseconds: 3500 }));
				const queued = yield* delegationHarness(
					dir,
					({ invoke }) =>
						Effect.gen(function* () {
							const sessions = yield* SessionService;
							const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
							const taskId = yield* delegateHelper(invoke);
							const child = yield* until(store.get(taskId), (t) => t.status === "paused");
							const second = yield* callTask(invoke, "delegate_task", {
								requestId: "second",
								role: "research",
								agent: "claude",
								model: "replay",
								prompt: "another",
							});
							const { taskId: id } = yield* Schema.decodeEffect(
								Schema.fromJsonString(Schema.Struct({ taskId: Schema.String })),
							)(second.text);
							const waiting = yield* until(store.get(id), (t) => t.limitResetsAt === resetsAt);
							expect(waitingFor(waiting, [])).toEqual({ kind: "limit", resetsAt });
							yield* finishChild(yield* delegate(invoke, "other"));
							// Whichever wins, a cancelled helper never keeps working.
							yield* Effect.all(
								[
									Effect.exit(sessions.continueAfterLimit(child.sessionId ?? "")),
									(yield* Orchestrator).control(taskId, "cancel", ""),
								],
								{ concurrency: 2 },
							);
							expect((yield* store.get(taskId)).status).toBe("cancelled");
							const stopped = yield* until(
								sessions.findSession(child.executionWorkspaceId ?? "", child.sessionId ?? ""),
								(s) => s?.status !== "running" && s?.status !== "awaitingApproval" && !s?.limitPause,
							);
							expect(stopped?.limitPause).toBeNull();
							expect((yield* store.get(id)).status).toBe("queued");
							return id;
						}),
					data,
					true,
					limitedHelper(resetsAt),
				);
				yield* withServices(data)(
					Effect.gen(function* () {
						const store = yield* makeTaskStore.pipe(Effect.provide(SecureRandom.layerWebCrypto));
						const started = yield* until(store.get(queued), (t) => t.status === "awaitingApproval");
						expect(Date.parse(started.updatedAt)).toBeGreaterThanOrEqual(Date.parse(resetsAt));
						expect(started.limitResetsAt).toBeNull();
					}),
				);
			}),
		),
	30000,
);
