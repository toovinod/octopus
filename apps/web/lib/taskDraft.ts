import type { TaskInput } from "@repo/contracts/TaskRpcs";

export type Delegation = Pick<TaskInput, "agent" | "model" | "prompt" | "isolated">;

// Model output is only a suggestion. Keep the wire payload limited to reviewed fields.
export function parseDelegation(text: string): Delegation | null {
	try {
		const value: unknown = JSON.parse(text);
		if (!value || typeof value !== "object") return null;
		const { agent, model, prompt, isolated } = value as Record<string, unknown>;
		if (
			(agent !== "claude" && agent !== "codex") ||
			typeof model !== "string" ||
			!model.trim() ||
			typeof prompt !== "string" ||
			!prompt.trim() ||
			typeof isolated !== "boolean"
		)
			return null;
		return { agent, model, prompt, isolated };
	} catch {
		return null;
	}
}
