import type { AgentEvent } from "@repo/contracts/AgentEvent";

export type Progress = { key: string; text: string };

export const agentProgress = (previous: Progress | null, event: AgentEvent): Progress | null => {
	switch (event.type) {
		case "message.delta":
		case "tool.delta": {
			const key = event.type + event.itemId;
			const prefix = !event.snapshot && previous?.key === key ? previous.text : "";
			return { key, text: (prefix + event.text).slice(-180) };
		}
		case "message.completed":
			return { key: event.itemId, text: event.text.slice(-180) };
		case "reasoning.delta":
		case "reasoning.completed":
			return { key: event.itemId, text: "Thinking…" };
		case "tool.started": {
			const tool = event.tool;
			const text =
				tool.kind === "command"
					? tool.command
					: tool.kind === "fileChange"
						? "Editing files…"
						: tool.kind === "mcpCall"
							? tool.tool
							: tool.name;
			return { key: event.itemId, text };
		}
		case "tool.completed":
			return { key: event.itemId, text: event.output?.slice(-180) || `Tool ${event.status}` };
		case "turn.completed":
			return null;
		default:
			return previous;
	}
};
