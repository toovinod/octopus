import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { TaskTools, taskSpecs, callTask } from "./TaskTools.ts";
import { taskServer } from "./claude/taskServer.ts";
import { Context, Effect } from "effect";
import { expect, test } from "bun:test";

test("only registered leads have task tools", async () => {
	await Effect.gen(function* () {
		const tools = yield* TaskTools;
		const invoke = () => Effect.succeed("ok");
		yield* tools.register("lead", invoke);
		expect(yield* tools.lookup("lead")).toBe(invoke);
		expect(yield* tools.lookup("child")).toBeUndefined();
		yield* tools.remove("lead");
		expect(yield* tools.lookup("lead")).toBeUndefined();
	}).pipe(Effect.provide(TaskTools.layer), Effect.runPromise);
});

test("Claude's SDK server lists the shared tools, validates arguments and returns text", async () => {
	const calls: unknown[] = [];
	const { mcpServers } = taskServer(
		(name, args) =>
			Effect.sync(() => {
				calls.push([name, args]);
				return "done";
			}),
		Context.empty(),
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "1" });
	await mcpServers.octopus_tasks.instance.connect(serverTransport);
	await client.connect(clientTransport);
	const { tools } = await client.listTools();
	expect(tools.map((tool) => tool.name)).toEqual(taskSpecs.map((tool) => tool.name));
	const discovery = await client.callTool({ name: "provider_capabilities", arguments: {} });
	expect(discovery.content).toEqual([{ type: "text", text: "done" }]);
	const invalid = await client.callTool({ name: "task_result", arguments: {} });
	expect(invalid.isError).toBe(true);
	const result = await client.callTool({ name: "task_result", arguments: { taskId: "one" } });
	expect(result.content).toEqual([{ type: "text", text: "done" }]);
	expect(calls).toEqual([
		["provider_capabilities", {}],
		["task_result", { taskId: "one" }],
	]);
	await client.close();
});

test("tool policy rejections are failures to the provider", async () => {
	const rejected = await Effect.runPromise(
		callTask(() => Effect.succeed(JSON.stringify({ error: "Unknown child." })), "task_cancel", { taskId: "other" }),
	);
	expect(rejected.success).toBe(false);
});
