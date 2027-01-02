import {
	TaskContextUsage,
	Task,
	TaskError,
	TaskErrorCode,
	type TaskInput,
	type TaskEvent,
	type TaskUpdate,
} from "@repo/contracts/TaskRpcs";
import {
	agentSession,
	sessionEvent,
	task,
	taskEvent,
	taskRun,
	taskEffect,
	taskReceipt,
	project,
	workspace,
} from "../database/schema.ts";
import { getTableColumns, eq, inArray, isNotNull, and, or, desc, gt, lt, count, sql } from "drizzle-orm";
import { Option, Effect, Schema, Stream, PubSub } from "effect";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import { RequiresGitError } from "@repo/contracts/Project";
import type { SecureRandom } from "effect/crypto";
import { nowIso } from "../database/nowIso.ts";
import { newId } from "../database/newId.ts";

// The cause stays in the daemon. Logs and spans read it, and the wire carries only the error's own fields.
export const rejectTask = (code: TaskErrorCode, message: string, cause?: unknown) =>
	Object.assign(new TaskError({ code, message }), cause === undefined ? {} : { cause });
// A refusal kept in a receipt. One written before refusals had codes holds only its sentence.
export const rejectedReceipt = ({ code, message }: TaskError) => `!rejected:${code}:${message}`;
const isCode = Schema.is(TaskErrorCode);
const readRejection = (response: string) => {
	const text = response.slice("!rejected:".length);
	const code = text.slice(0, text.indexOf(":"));
	return isCode(code) ? rejectTask(code, text.slice(code.length + 1)) : rejectTask("internal", text);
};
const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TaskContextUsage));
const decode = Schema.decodeUnknownEffect(Task);
type Delivery = typeof taskEffect.$inferInsert;
type Change = { state: Task; kind: string; detail?: string; insert?: boolean };
export type Receipt = { id: string; fingerprint: string; response: string };
export const makeTaskStore = Effect.gen(function* () {
	const database = yield* LocalDatabase;
	const ids = yield* Effect.context<SecureRandom.SecureRandom>();
	const id = newId.pipe(Effect.provide(ids));
	// A signal only invalidates the cursor. A slow client catches up from the journal.
	const changed = yield* PubSub.sliding<void>(1);
	const invalidate = PubSub.publish(changed, undefined);
	const read = Effect.fnUntraced(function* (condition: ReturnType<typeof eq>) {
		const rows = yield* database.query((db) =>
			db.select({ state: task.state }).from(task).where(condition).orderBy(task.id),
		);
		return yield* Effect.forEach(rows, (row) => decode(row.state));
	});
	const get = Effect.fnUntraced(function* (id: string) {
		const [found] = yield* read(eq(task.id, id));
		if (!found) return yield* rejectTask("notFound", "Task no longer exists.");
		return found;
	});
	const list = (workspaceId: string) => read(eq(task.workspaceId, workspaceId));
	const children = (parentId: string) => read(sql`json_extract(${task.state}, '$.parentId') = ${parentId}`);
	const commit = Effect.fn("TaskStore.commit")(function* (
		changes: readonly Change[],
		deliveries: readonly Delivery[] = [],
		receipt?: Receipt,
	) {
		const first = changes[0];
		if (!first) return;
		yield* database.query((db) =>
			db.transaction((tx) =>
				Effect.gen(function* () {
					// First, so a result for a lead that ends in this same commit is retained with the others.
					if (deliveries.length)
						yield* tx
							.insert(taskEffect)
							.values([...deliveries])
							.onConflictDoNothing();
					for (const { state, kind, detail = "", insert } of changes) {
						const { workspaceId, attempt, status, updatedAt, sessionId, result } = state;
						if (insert) yield* tx.insert(task).values({ id: state.id, workspaceId, status, state });
						else {
							const rows = yield* tx
								.update(task)
								.set({ state, status })
								.where(eq(task.id, state.id))
								.returning({ id: task.id });
							if (!rows.length) continue;
						}
						yield* tx.insert(taskEvent).values({
							workspaceId,
							taskId: state.id,
							state,
							attempt,
							kind,
							at: updatedAt,
							detail: detail.slice(0, 512),
						});
						if (attempt > 0 && status !== "queued" && status !== "blocked") {
							const run = { sessionId, workspaceId: state.executionWorkspaceId, status, result, updatedAt };
							yield* tx
								.insert(taskRun)
								.values({ ...run, taskId: state.id, attempt, startedAt: updatedAt })
								.onConflictDoUpdate({ target: [taskRun.taskId, taskRun.attempt], set: run });
						}
						// Its chat is stopped after this commit. A crash before that must not let the reset start it again.
						if (status === "cancelled" && sessionId)
							yield* tx
								.update(agentSession)
								.set({ limitPause: sql`json_set(${agentSession.limitPause}, '$.continueAtReset', json('false'))` })
								.where(and(eq(agentSession.id, sessionId), isNotNull(agentSession.limitPause)));
						if (["completed", "interrupted", "failed", "cancelled"].includes(status)) {
							const outstanding = (from: string) =>
								and(eq(taskEffect.taskId, state.id), eq(taskEffect.attempt, attempt), eq(taskEffect.status, from));
							// Results stay readable when the lead ends. A wake already in flight may have reached the provider.
							for (const [from, to, kinds] of [
								["pending", "retained", ["result"]],
								["dispatching", "uncertain", ["result", "message", "redirect"]],
							] as const)
								yield* tx
									.update(taskEffect)
									.set({ status: to })
									.where(and(outstanding(from), inArray(taskEffect.kind, [...kinds])));
							yield* tx
								.update(taskEffect)
								.set({ status: "closed" })
								.where(
									and(
										eq(taskEffect.taskId, state.id),
										eq(taskEffect.attempt, attempt),
										inArray(taskEffect.status, ["pending", "dispatching"]),
									),
								);
						}
					}
					if (receipt)
						yield* tx
							.insert(taskReceipt)
							.values({ ...receipt, workspaceId: first.state.workspaceId, createdAt: first.state.updatedAt });
				}),
			),
		);
		yield* invalidate;
	}, Effect.uninterruptible);
	const receipt = Effect.fnUntraced(function* (key: string, fingerprint: string) {
		const [row] = yield* database.query((db) => db.select().from(taskReceipt).where(eq(taskReceipt.id, key)));
		if (!row) return null;
		if (row.fingerprint !== fingerprint)
			return yield* rejectTask("conflict", "Request ID already used for a different command.");
		if (row.response === null)
			return yield* rejectTask("uncertain", "Previous command outcome uncertain. Inspect the task before retrying.");
		if (row.response.startsWith("!rejected:")) return yield* readRejection(row.response);
		return row.response;
	});
	const reserve = Effect.fnUntraced(function* (workspaceId: string, id: string, fingerprint: string) {
		const createdAt = yield* nowIso;
		yield* database.query((db) => db.insert(taskReceipt).values({ workspaceId, id, fingerprint, createdAt }));
	});
	const respond = (id: string, response: string) =>
		database.query((db) => db.update(taskReceipt).set({ response }).where(eq(taskReceipt.id, id)));
	const create = Effect.fn("TaskStore.create")(function* (
		input: TaskInput &
			Pick<
				Task,
				| "sourceTaskId"
				| "delegatedBySessionId"
				| "effort"
				| "billing"
				| "providerInstanceId"
				| "providerAuthEpoch"
				| "sharedRead"
				| "snapshot"
				| "notIncluded"
			>,
		executionWorkspaceId: string | null = null,
		messages: readonly string[] = [],
		command?: Omit<Receipt, "response">,
		conversationSession?: string,
		prior?: { changes: readonly Change[]; deliveries: readonly Delivery[] },
	) {
		if (!input.prompt.trim() || input.prompt.length > 64000 || !input.model.trim() || input.model.length > 256)
			return yield* rejectTask("invalidInput", "Choose a model and enter a task of up to 64,000 characters.");
		if (input.team && (!input.team.model.trim() || input.team.model.length > 256 || input.checkpoint))
			return yield* rejectTask("invalidInput", "Choose a worker model and branch from HEAD for team tasks.");
		if (input.checkpoint && !input.isolated)
			return yield* rejectTask("invalidInput", "Branching needs an isolated workspace.");
		if (input.isolated) {
			const [owner] = yield* database.query((db) =>
				db
					.select({ kind: project.kind })
					.from(workspace)
					.innerJoin(project, eq(project.id, workspace.projectId))
					.where(eq(workspace.id, input.workspaceId)),
			);
			if (owner?.kind === "folder") return yield* rejectTask("conflict", new RequiresGitError({}).message);
		}
		for (const id of new Set([...input.dependsOn, ...(input.parentId ? [input.parentId] : [])])) {
			if ((yield* get(id)).workspaceId !== input.workspaceId)
				return yield* rejectTask("invalidInput", "Tasks must belong to the same workspace.");
		}
		const state: Task = {
			...input,
			id: yield* newId.pipe(Effect.provide(ids)),
			sessionId: null,
			executionWorkspaceId,
			status: "queued",
			result: "",
			messages,
			attempt: 0,
			...(conversationSession
				? { conversation: true, sessionId: conversationSession, attempt: 1, status: "running" as const }
				: {}),
			updatedAt: yield* nowIso,
		};
		yield* commit(
			[...(prior?.changes ?? []), { state, insert: true, kind: state.status, detail: state.prompt.slice(0, 120) }],
			prior?.deliveries,
			command ? { ...command, response: state.id } : undefined,
		);
		return state;
	});
	const save = Effect.fnUntraced(function* (
		current: Task,
		patch: Partial<Task>,
		kind?: string,
		detail?: string,
		deliveries: readonly Delivery[] = [],
		receipt?: Receipt,
	) {
		const state = {
			...current,
			...patch,
			...(current.worktreeOutcome && patch.status && patch.status !== current.status ? { worktreeOutcome: null } : {}),
			updatedAt: yield* nowIso,
		};
		yield* commit([{ state, kind: kind ?? patch.status ?? "updated", detail: detail ?? "" }], deliveries, receipt);
		return state;
	});
	// When the task last entered the queue, as a new task, a retry or one whose dependency cleared.
	const queuedAt = Effect.fnUntraced(function* (id: string) {
		const [row] = yield* database.query((db) =>
			db
				.select({ at: taskEvent.at })
				.from(taskEvent)
				.where(and(eq(taskEvent.taskId, id), inArray(taskEvent.kind, ["queued", "retry"])))
				.orderBy(desc(taskEvent.sequence))
				.limit(1),
		);
		return Date.parse((yield* Effect.fromNullishOr(row)).at);
	});
	const diagnostics = Effect.fn("TaskStore.diagnostics")(function* (id: string, before: number | null) {
		yield* get(id);
		const runs = yield* database.query((db) =>
			db
				.select({
					...getTableColumns(taskRun),
					// Reverse seek by session and sequence only when inspecting a page of attempts.
					usage: sql<
						string | null
					>`(select payload from sessionEvent where sessionId = "taskRun"."sessionId" and type = 'usage.updated' order by sequence desc limit 1)`,
				})
				.from(taskRun)
				.where(and(eq(taskRun.taskId, id), before === null ? undefined : lt(taskRun.attempt, before)))
				.orderBy(desc(taskRun.attempt))
				.limit(10),
		);
		const { attempt, kind, status } = taskEffect;
		const dispatches = yield* database.query((db) =>
			db
				.select({ attempt, kind, status, count: count() })
				.from(taskEffect)
				.where(
					and(
						eq(taskEffect.taskId, id),
						inArray(
							attempt,
							runs.map((run) => run.attempt),
						),
					),
				)
				.groupBy(attempt, kind, status),
		);
		return {
			runs: runs.map(({ usage, ...run }) => ({
				...run,
				usage: usage === null ? null : Option.getOrNull(decodeUsage(usage)),
			})),
			dispatches,
		};
	});
	const pendingFor = (taskId: string, attempt: number) =>
		database.query((db) =>
			db
				.select()
				.from(taskEffect)
				.where(
					and(
						eq(taskEffect.taskId, taskId),
						eq(taskEffect.attempt, attempt),
						inArray(taskEffect.status, ["pending", "dispatching"]),
					),
				)
				.orderBy(taskEffect.createdAt, taskEffect.id),
		);
	// Wakes claimed or marked sent whose message the chat never stored. A send returns before the chat stores the
	// message, so a daemon that died in between leaves one marked sent that nobody may have received.
	const unrecorded = Effect.fn("TaskStore.unrecorded")(function* (taskId: string, attempt: number, sessionId: string) {
		const candidates = yield* database.query((db) =>
			db
				.select()
				.from(taskEffect)
				.where(
					and(
						eq(taskEffect.taskId, taskId),
						eq(taskEffect.attempt, attempt),
						inArray(taskEffect.kind, ["result", "message", "redirect"]),
						or(
							eq(taskEffect.status, "dispatching"),
							and(eq(taskEffect.status, "sent"), isNotNull(taskEffect.generation)),
						),
					),
				),
		);
		if (candidates.length === 0) return [];
		// Read once for all of them, since a long chat holds many events.
		const messages = yield* database.query((db) =>
			db
				.select({ text: sql<string>`json_extract(${sessionEvent.payload}, '$.text')` })
				.from(sessionEvent)
				.where(and(eq(sessionEvent.sessionId, sessionId), eq(sessionEvent.type, "user.message"))),
		);
		return candidates.filter(
			({ generation }) =>
				generation === null || !messages.some(({ text }) => text.includes(`(delivery ${generation})`)),
		);
	});
	// Transitions only rows still in an expected state, so a wake and a consuming read cannot both take one.
	const mark = (ids: readonly string[], status: string, from?: readonly string[], generation?: string | null) =>
		database
			.query((db) =>
				db
					.update(taskEffect)
					.set(generation === undefined ? { status } : { status, generation })
					.where(and(inArray(taskEffect.id, [...ids]), from ? inArray(taskEffect.status, [...from]) : undefined))
					.returning({ id: taskEffect.id }),
			)
			.pipe(Effect.map((rows) => rows.map((row) => row.id)));
	const outstandingFor = (taskId: string) =>
		and(
			eq(taskEffect.taskId, taskId),
			inArray(taskEffect.kind, ["result", "message", "redirect"]),
			inArray(taskEffect.status, ["pending", "dispatching", "retained", "uncertain"]),
		);
	const inbox = (taskId: string) => {
		const { body: _body, ...columns } = getTableColumns(taskEffect);
		return database.query((db) =>
			db.select(columns).from(taskEffect).where(outstandingFor(taskId)).orderBy(taskEffect.createdAt, taskEffect.id),
		);
	};
	const uncertainRedirects = (taskId: string, attempt: number) =>
		database.query((db) =>
			db.$count(
				taskEffect,
				and(
					eq(taskEffect.taskId, taskId),
					eq(taskEffect.attempt, attempt),
					eq(taskEffect.kind, "redirect"),
					eq(taskEffect.status, "uncertain"),
				),
			),
		);
	const undelivered = (taskId: string, sender: string) =>
		database.query((db) =>
			db
				.select()
				.from(taskEffect)
				.where(and(outstandingFor(taskId), eq(taskEffect.sender, sender)))
				.orderBy(taskEffect.createdAt, taskEffect.id),
		);
	const delivery = (id: string) =>
		database
			.query((db) => db.select().from(taskEffect).where(eq(taskEffect.id, id)))
			.pipe(Effect.map((rows) => rows[0]));
	const watch = (workspaceId: string) =>
		Stream.unwrap(
			Effect.gen(function* () {
				const subscription = yield* PubSub.subscribe(changed);
				let cursor = 0;
				const page = Effect.fnUntraced(function* (snapshot: boolean) {
					const rows = yield* database.query((db) =>
						db
							.select({
								sequence: taskEvent.sequence,
								taskId: taskEvent.taskId,
								attempt: taskEvent.attempt,
								kind: taskEvent.kind,
								at: taskEvent.at,
								detail: taskEvent.detail,
							})
							.from(taskEvent)
							.where(and(eq(taskEvent.workspaceId, workspaceId), gt(taskEvent.sequence, cursor)))
							.orderBy(desc(taskEvent.sequence))
							.limit(201),
					);
					const reset = snapshot || rows.length > 200;
					const events: TaskEvent[] = rows
						.slice(0, 200)
						.reverse()
						.map(({ sequence, ...row }) => ({ ...row, id: String(sequence) }));
					cursor = rows[0]?.sequence ?? cursor;
					const tasks = reset
						? yield* list(workspaceId)
						: yield* read(inArray(task.id, [...new Set(events.map((row) => row.taskId))]));
					return { tasks, events, snapshot: reset } satisfies TaskUpdate;
				});
				return Stream.concat(
					Stream.fromEffect(page(true)),
					Stream.fromSubscription(subscription).pipe(
						Stream.mapEffect(() => page(false)),
						Stream.filter((update) => update.events.length > 0),
					),
				);
			}),
		);
	// Import pre-journal tasks once. Restore only a missing or divergent projection.
	const recover = database.query((db) =>
		db.transaction((tx) =>
			Effect.gen(function* () {
				yield* tx.run(sql`insert into taskEvent (workspaceId,taskId,attempt,kind,at,detail,state)
 select workspaceId,id,json_extract(state,'$.attempt'),'imported',json_extract(state,'$.updatedAt'),'',state from task
 where not exists(select 1 from taskEvent where taskId=task.id)`);
				yield* tx.run(sql`insert into task (id,workspaceId,status,state)
 select taskId,workspaceId,json_extract(state,'$.status'),state from taskEvent where sequence in (select max(sequence) from taskEvent group by taskId)
 on conflict(id) do update set status=excluded.status,state=excluded.state where task.state<>excluded.state or task.status<>excluded.status`);
				yield* tx.run(sql`insert into taskRun (taskId,attempt,sessionId,workspaceId,status,startedAt,updatedAt,result)
 select taskId,attempt,json_extract(state,'$.sessionId'),json_extract(state,'$.executionWorkspaceId'),json_extract(state,'$.status'),firstAt,at,json_extract(state,'$.result') from taskEvent join (select min(at) firstAt,max(sequence) lastSeq from taskEvent where attempt>0 and json_extract(state,'$.status') not in ('queued','blocked') group by taskId,attempt) on sequence=lastSeq where true on conflict(taskId,attempt) do update set sessionId=excluded.sessionId,workspaceId=excluded.workspaceId,status=excluded.status,startedAt=excluded.startedAt,updatedAt=excluded.updatedAt,result=excluded.result where taskRun.updatedAt<>excluded.updatedAt or taskRun.status<>excluded.status or taskRun.result<>excluded.result`);
			}),
		),
	);
	return {
		create,
		get,
		list,
		children,
		commit,
		save,
		watch,
		recover,
		receipt,
		reserve,
		respond,
		id,
		pendingFor,
		unrecorded,
		diagnostics,
		queuedAt,
		mark,
		inbox,
		undelivered,
		uncertainRedirects,
		delivery,
		changes: PubSub.subscribe(changed),
		origin: (sessionId: string) =>
			database
				.query((db) =>
					db
						.select({ workspaceId: task.workspaceId, taskId: taskRun.taskId, attempt: taskRun.attempt })
						.from(taskRun)
						.innerJoin(task, eq(task.id, taskRun.taskId))
						.where(eq(taskRun.sessionId, sessionId))
						.limit(1),
				)
				.pipe(Effect.map((rows) => rows[0] ?? null)),
		activeBySession: (sessionId: string) =>
			read(
				sql`${task.status} in ('starting','running','awaitingApproval','paused') and json_extract(${task.state}, '$.sessionId') = ${sessionId}`,
			).pipe(Effect.map((rows) => rows[0])),
		active: read(inArray(task.status, ["starting", "running", "awaitingApproval", "paused"])),
		pending: read(inArray(task.status, ["queued", "blocked"])),
	};
});
