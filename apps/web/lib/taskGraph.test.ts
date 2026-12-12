import { mergeRows, taskGraph } from "./taskGraph.ts";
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
