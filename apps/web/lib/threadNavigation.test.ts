import { ordinaryWorkspace, threadTitle } from "./threadNavigation.ts";
import { expect, test } from "bun:test";

test("untitled threads have a neutral label and renames are respected", () => {
	for (const title of [null, "", "  "]) expect(threadTitle({ title })).toBe("New thread");
	expect(threadTitle({ title: "Audit parser" })).toBe("Audit parser");
});
test("only generated worktrees are hidden", () => {
	for (const prefix of ["task", "checkpoint"]) {
		const branch = `${prefix}-${"ab".repeat(24)}`;
		expect(ordinaryWorkspace({ kind: "worktree", branch })).toBe(false);
		expect(ordinaryWorkspace({ kind: "inPlace", branch })).toBe(true);
		expect(ordinaryWorkspace({ kind: "worktree", branch: `${prefix}-fix` })).toBe(true);
	}
	expect(ordinaryWorkspace(undefined)).toBe(false);
});
