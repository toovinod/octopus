import { Context, Effect, Layer, Option, Schema } from "effect";

export type TaskInvoke = (name: string, args: unknown) => Effect.Effect<string>;

export class TaskTools extends Context.Service<
	TaskTools,
	{
		register(sessionId: string, invoke: TaskInvoke): Effect.Effect<void>;
		remove(sessionId: string): Effect.Effect<void>;
		lookup(sessionId: string): Effect.Effect<TaskInvoke | undefined>;
	}
>()("octopus/daemon/agents/TaskTools") {
	static readonly layer = Layer.effect(
		TaskTools,
		Effect.sync(() => {
			const leads = new Map<string, TaskInvoke>();
			return TaskTools.of({
				register: (id, invoke) =>
					Effect.sync(() => {
						leads.set(id, invoke);
					}),
				remove: (id) =>
					Effect.sync(() => {
						leads.delete(id);
					}),
				lookup: (id) => Effect.sync(() => leads.get(id)),
			});
		}),
	);
}

const taskId = Schema.String;
const requestId = Schema.String;
const definitions = [
	[
		"delegate_task",
		"Start a child task. Reuse requestId only for retries.",
		Schema.Struct({
			requestId,
			prompt: Schema.String,
			role: Schema.Literals(["implementation", "review", "research"]),
			dependsOn: Schema.optionalKey(Schema.Array(taskId)),
			sourceTaskId: Schema.optionalKey(taskId),
		}),
	],
	["task_status", "Check one task or all tasks.", Schema.Struct({ taskId: Schema.optionalKey(taskId) })],
	[
		"task_wait",
		"Wait for a task to finish or the timeout to expire.",
		Schema.Struct({ taskId, timeoutMs: Schema.optionalKey(Schema.Number) }),
	],
	["task_result", "Read a task's result.", Schema.Struct({ taskId })],
	[
		"task_message",
		"Send a follow-up to a task. Reuse requestId only for retries.",
		Schema.Struct({ taskId, text: Schema.String, requestId }),
	],
	["task_cancel", "Cancel a task.", Schema.Struct({ taskId })],
	["task_list", "List this lead's tasks.", Schema.Struct({})],
] as const;

export const taskSpecs = definitions.map(([name, description, schema]) => ({
	name,
	description,
	inputSchema: { ...Schema.toJsonSchemaDocument(schema).schema, type: "object" as const, additionalProperties: false },
}));

const toolFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));
export const callTask = Effect.fn("callTask")(
	function* (invoke: TaskInvoke, name: string, args: unknown) {
		const definition = definitions.find(([tool]) => tool === name);
		if (!definition || Option.isNone(Schema.decodeUnknownOption(definition[2], { onExcessProperty: "error" })(args)))
			return { success: false, text: "Unknown task tool or invalid arguments." };
		const text = yield* invoke(name, args);
		return { success: Option.isNone(toolFailure(text)), text };
	},
	Effect.catchCause(() => Effect.succeed({ success: false, text: "Task tool failed." })),
);
