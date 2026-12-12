import { Task, TaskError, type TaskInput } from "@repo/contracts/TaskRpcs";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import type { SecureRandom } from "effect/crypto";
import { nowIso } from "../database/nowIso.ts";
import { newId } from "../database/newId.ts";
import { task } from "../database/schema.ts";
import { eq, inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";

export const rejectTask = (message: string) => new TaskError({ message });
const decode = Schema.decodeUnknownEffect(Task);
export const makeTaskStore = Effect.gen(function* () {
	const database = yield* LocalDatabase;
	const ids = yield* Effect.context<SecureRandom.SecureRandom>();
	const read = Effect.fnUntraced(function* (condition: ReturnType<typeof eq>) {
		const rows = yield* database.query((db) =>
			db.select({ state: task.state }).from(task).where(condition).orderBy(task.id),
		);
		return yield* Effect.forEach(rows, (row) => decode(row.state));
	});
	const get = Effect.fnUntraced(function* (id: string) {
		const [found] = yield* read(eq(task.id, id));
		if (!found) return yield* rejectTask("Task no longer exists.");
		return found;
	});
	const list = (workspaceId: string) => read(eq(task.workspaceId, workspaceId));
	const create = Effect.fn("TaskStore.create")(function* (
		input: TaskInput,
		executionWorkspaceId: string | null = null,
		messages: readonly string[] = [],
	) {
		if (!input.prompt.trim() || input.prompt.length > 64000 || !input.model.trim() || input.model.length > 256)
			return yield* rejectTask("Choose a model and enter a task of up to 64,000 characters.");
		if (input.team && (!input.team.model.trim() || input.team.model.length > 256 || input.checkpoint))
			return yield* rejectTask("Choose a worker model and branch from HEAD for team tasks.");
		if (input.checkpoint && !input.isolated) return yield* rejectTask("Branching needs an isolated workspace.");
		if (input.dependsOn.length > 32) return yield* rejectTask("Choose at most 32 dependencies.");
		for (const id of new Set([...input.dependsOn, ...(input.parentId ? [input.parentId] : [])])) {
			if ((yield* get(id)).workspaceId !== input.workspaceId)
				return yield* rejectTask("Tasks must belong to the same workspace.");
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
			updatedAt: yield* nowIso,
		};
		yield* database.query((db) =>
			db.insert(task).values({ id: state.id, workspaceId: state.workspaceId, status: state.status, state }),
		);
		return state;
	});
	const save = Effect.fnUntraced(function* (current: Task, patch: Partial<Task>) {
		const state = { ...current, ...patch, updatedAt: yield* nowIso };
		const updated = yield* database.query((db) =>
			db.update(task).set({ state, status: state.status }).where(eq(task.id, state.id)).returning({ id: task.id }),
		);
		if (!updated.length) return yield* rejectTask("Task was removed.");
		return state;
	});
	// Commit the result, parent notification and any delegated work together.
	const settle = Effect.fn("TaskStore.settle")(function* (
		finished: Task,
		parent: Task | undefined,
		workers: readonly string[],
	) {
		const updatedAt = yield* nowIso;
		const children: Task[] = [];
		if (finished.team && workers.length) {
			const child = Effect.fnUntraced(function* (
				agent: TaskInput["agent"],
				model: string,
				prompt: string,
				dependsOn: readonly string[],
			) {
				return {
					agent,
					model,
					prompt,
					dependsOn,
					id: yield* newId.pipe(Effect.provide(ids)),
					workspaceId: finished.workspaceId,
					parentId: finished.id,
					isolated: true,
					checkpoint: null,
					sessionId: null,
					executionWorkspaceId: null,
					status: "queued",
					attempt: 0,
					result: "",
					messages: [],
					updatedAt,
				} satisfies Task;
			});
			for (const prompt of workers) children.push(yield* child(finished.team.agent, finished.team.model, prompt, []));
			children.push(
				yield* child(
					finished.agent,
					finished.model,
					"Summarize the worker results for this objective. Report unresolved issues. Do not edit files or merge.\n" +
						finished.prompt,
					children.map((item) => item.id),
				),
			);
		}
		yield* database.query((db) =>
			db.transaction((tx) =>
				Effect.gen(function* () {
					for (const state of parent ? [finished, parent] : [finished])
						yield* tx.update(task).set({ state, status: state.status }).where(eq(task.id, state.id));
					if (children.length)
						yield* tx.insert(task).values(
							children.map((state) => ({
								id: state.id,
								workspaceId: state.workspaceId,
								status: state.status,
								state,
							})),
						);
				}),
			),
		);
	});
	return {
		create,
		settle,
		get,
		list,
		save,
		active: read(inArray(task.status, ["starting", "running", "awaitingApproval"])),
		pending: read(inArray(task.status, ["queued", "blocked"])),
	};
});
