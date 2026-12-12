import { dependencyLayout, reviewQueue, mergeRows, taskGraph } from "./taskGraph.ts";
import { expect, test } from "bun:test";

test("snapshots discard stale data and replayed updates replace rows once", () => {
	const stale = [{ id: "a", detail: "old" }];
	const next = [{ id: "b", detail: "new" }];
	expect(mergeRows(stale, next, true)).toEqual(next);
	const updates = [...next, { id: "a", detail: "changed" }];
	expect(mergeRows(mergeRows(stale, updates, false), updates, false)).toEqual([
		{ id: "a", detail: "changed" },
		...next,
	]);
	expect(mergeRows(stale, [], true)).toEqual([]);
});

test("parents precede children regardless of arrival order and missing parents stay visible", () => {
	const rows = taskGraph([
		{ id: "child", parentId: "lead" },
		{ id: "lead", parentId: null },
		{ id: "other", parentId: "missing" },
		{ id: "leaf", parentId: "child" },
	]);
	expect(rows.map(({ task, depth }) => [task.id, depth])).toEqual([
		["lead", 0],
		["child", 1],
		["leaf", 2],
		["other", 0],
	]);
});

test("parallel workers align and fan-in waits for the deepest dependency", () => {
	const { positions, edges, cyclic } = dependencyLayout([
		{ id: "review", parentId: "lead", dependsOn: ["a", "b", "b"] },
		{ id: "a", parentId: "lead", dependsOn: ["lead"] },
		{ id: "b", parentId: "lead", dependsOn: [] },
		{ id: "lead", parentId: null, dependsOn: [] },
	]);
	expect(positions.get("a")).toEqual({ column: 1, row: 0 });
	expect(positions.get("b")).toEqual({ column: 1, row: 1 });
	expect(positions.get("review")?.column).toBe(2);
	expect(edges).toHaveLength(5);
	expect(cyclic).toBe(false);
});

test("cyclic and missing links keep every task inspectable", () => {
	const graph = dependencyLayout([
		{ id: "a", parentId: null, dependsOn: ["b"] },
		{ id: "b", parentId: "a", dependsOn: [] },
		{ id: "c", parentId: "missing", dependsOn: [] },
	]);
	expect(graph.cyclic).toBe(true);
	expect(graph.positions.size).toBe(3);
	expect(graph.edges).toHaveLength(2);
});

test("review queue separates worktree history, links reviews and excludes read-only or shared work", () => {
	const base = {
		id: "work",
		workspaceId: "root",
		executionWorkspaceId: "child",
		status: "completed",
		isolated: true,
		checkpoint: null,
		updatedAt: "now",
	} as const;
	const review = { ...base, id: "review", role: "review", sourceTaskId: "work", status: "failed" } as const;
	const merged = { ...base, id: "merged", worktreeOutcome: "integrated" } as const;
	expect(
		reviewQueue([
			merged,
			review,
			{ ...base, role: "research" },
			{ ...base, executionWorkspaceId: "root" },
			{ ...base, checkpoint: { sessionId: "s", messageId: "m" } },
			{ ...base, status: "running" },
			base,
		]),
	).toEqual([
		{ task: base, reviews: [review] },
		{ task: merged, reviews: [] },
	]);
});
