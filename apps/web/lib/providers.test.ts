import { AgentKind } from "@repo/contracts/AgentSession";
import { providers, taskProvider } from "./providers.ts";
import { test, expect } from "bun:test";

test("only declared providers may receive a task", () => {
	for (const kind of AgentKind.literals) {
		expect(taskProvider(kind)).toBe(kind);
		expect(providers[kind].name).toBeTruthy();
	}
	for (const value of [null, undefined, "", "Codex", "unknown", {}, ["codex"], "constructor", "__proto__"])
		expect(taskProvider(value)).toBeUndefined();
});
