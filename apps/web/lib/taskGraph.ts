import type { Task } from "@repo/contracts/TaskRpcs";

export function mergeRows<T extends { readonly id: string }>(
	previous: readonly T[],
	incoming: readonly T[],
	snapshot: boolean,
): readonly T[] {
	if (snapshot) return incoming;
	if (!incoming.length) return previous;
	const rows = new Map(previous.map((row) => [row.id, row]));
	for (const row of incoming) rows.set(row.id, row);
	return [...rows.values()];
}

export function taskGraph<T extends Pick<Task, "parentId" | "id">>(tasks: readonly T[]) {
	const children = new Map<string | null, T[]>();
	const ids = new Set(tasks.map((task) => task.id));
	for (const task of tasks) {
		const parent = task.parentId && ids.has(task.parentId) ? task.parentId : null;
		const siblings = children.get(parent) ?? [];
		siblings.push(task);
		children.set(parent, siblings);
	}
	const rows: { task: T; depth: number }[] = [];
	function visit(parent: string | null, depth: number) {
		for (const task of children.get(parent) ?? []) {
			rows.push({ task, depth });
			visit(task.id, depth + 1);
		}
	}
	visit(null, 0);
	return rows;
}

// Parent links describe delegation, while dependency links describe scheduling.
// Use both for placement, but count each predecessor only once.
export function dependencyLayout<T extends Pick<Task, "id" | "parentId" | "dependsOn">>(tasks: readonly T[]) {
	const ids = new Set(tasks.map((t) => t.id));
	const pending = new Map<string, number>();
	const successors = new Map<string, string[]>();
	const edges: { from: string; to: string; dependency: boolean }[] = [];
	const columns = new Map<string, number>();
	const ready: string[] = [];
	for (const task of tasks) {
		const predecessors = new Set(task.dependsOn.filter((id) => ids.has(id)));
		if (task.parentId && ids.has(task.parentId)) predecessors.add(task.parentId);
		pending.set(task.id, predecessors.size);
		if (!predecessors.size) ready.push(task.id);
		for (const id of predecessors) {
			edges.push({ from: id, to: task.id, dependency: task.dependsOn.includes(id) });
			const list = successors.get(id) ?? [];
			list.push(task.id);
			successors.set(id, list);
		}
	}
	for (const id of ready) {
		for (const child of successors.get(id) ?? []) {
			columns.set(child, Math.max(columns.get(child) ?? 0, (columns.get(id) ?? 0) + 1));
			const left = (pending.get(child) ?? 1) - 1;
			pending.set(child, left);
			if (!left) ready.push(child);
		}
	}
	const counts = new Map<number, number>();
	const positions = new Map<string, { column: number; row: number }>();
	let width = 0,
		height = 0;
	for (const task of tasks) {
		const column = columns.get(task.id) ?? 0;
		const row = counts.get(column) ?? 0;
		counts.set(column, row + 1);
		positions.set(task.id, { column, row });
		width = Math.max(width, column + 1);
		height = Math.max(height, row + 1);
	}
	return { positions, edges, width, height, cyclic: ready.length !== tasks.length };
}

type Candidate = Pick<
	Task,
	| "id"
	| "role"
	| "sourceTaskId"
	| "status"
	| "isolated"
	| "workspaceId"
	| "executionWorkspaceId"
	| "checkpoint"
	| "worktreeOutcome"
	| "updatedAt"
>;
export function reviewQueue<T extends Candidate>(tasks: readonly T[]) {
	const reviews = new Map<string, T[]>();
	for (const task of tasks) {
		if (task.role !== "review" || !task.sourceTaskId) continue;
		const group = reviews.get(task.sourceTaskId) ?? [];
		group.push(task);
		reviews.set(task.sourceTaskId, group);
	}
	return tasks
		.filter(
			(t) =>
				t.status === "completed" &&
				t.isolated &&
				t.executionWorkspaceId &&
				t.executionWorkspaceId !== t.workspaceId &&
				!t.checkpoint &&
				(!t.role || t.role === "implementation"),
		)
		.sort(
			(a, b) =>
				Number(Boolean(a.worktreeOutcome)) - Number(Boolean(b.worktreeOutcome)) ||
				b.updatedAt.localeCompare(a.updatedAt),
		)
		.map((task) => ({ task, reviews: reviews.get(task.id) ?? [] }));
}
