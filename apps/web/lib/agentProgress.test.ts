import { agentProgress } from "./agentProgress.ts";
import { expect, test } from "bun:test";

test("team previews isolate items, bound output and omit reasoning text", () => {
	const delta = { type: "message.delta", itemId: "a", text: "hello" } as const;
	const first = agentProgress(null, delta);
	expect(agentProgress(first, { ...delta, text: "!" })?.text).toBe("hello!");
	expect(agentProgress(first, { ...delta, itemId: "b" })?.text).toBe("hello");
	expect(agentProgress(first, { ...delta, type: "tool.delta", text: "x".repeat(300) })?.text.length).toBe(180);
	expect(agentProgress(first, { ...delta, type: "reasoning.delta" })?.text).toBe("Thinking…");
});
