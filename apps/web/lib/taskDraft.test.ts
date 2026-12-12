import { parseDelegation } from "./taskDraft.ts";
import { expect, test } from "bun:test";

test("delegation only forwards reviewed child fields", () => {
	const draft = { agent: "codex", model: "example", prompt: "Review tests", isolated: false } as const;
	expect(parseDelegation(JSON.stringify({ ...draft, workspaceId: "other", action: "integrate" }))).toEqual(draft);
	for (const patch of [{ agent: "other" }, { model: "" }, { prompt: " " }, { isolated: "false" }])
		expect(parseDelegation(JSON.stringify({ ...draft, ...patch }))).toBeNull();
	for (const text of ["ordinary response", "null", "[]", "{}"]) expect(parseDelegation(text)).toBeNull();
});
