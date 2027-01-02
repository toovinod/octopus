import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callTask, taskSpecs, type TaskInvoke } from "../TaskTools.ts";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { type Context, Effect } from "effect";

// Use MCP's JSON Schema handlers so both providers share the same Effect schemas.
export const taskServer = (invoke: TaskInvoke, services: Context.Context<never>) => {
	const server = createSdkMcpServer({ name: "octopus_tasks", tools: [] });
	server.instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: taskSpecs }));
	server.instance.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
		const { success, text } = await Effect.runPromiseWith(services)(
			callTask(invoke, params.name, params.arguments ?? {}),
			{ signal },
		);
		return { content: [{ type: "text", text }], isError: !success };
	});
	return {
		mcpServers: { octopus_tasks: server },
		allowedTools: taskSpecs.map(({ name }) => `mcp__octopus_tasks__${name}`),
	};
};
