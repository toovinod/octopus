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
