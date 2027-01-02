import { AgentKind, type AgentSession } from "@repo/contracts/AgentSession";
import { Context, Effect, Layer, Option, Schema } from "effect";
import type { TaskErrorCode } from "@repo/contracts/TaskRpcs";

export type TaskInvoke = (name: string, args: unknown) => Effect.Effect<string>;

type ChatTools = (session: AgentSession) => TaskInvoke;
export class TaskTools extends Context.Service<
	TaskTools,
	{
		bindChats(factory: ChatTools): void;
		chat(session: AgentSession): TaskInvoke | undefined;
		register(sessionId: string, invoke: TaskInvoke): Effect.Effect<void>;
		remove(sessionId: string): Effect.Effect<void>;
		lookup(sessionId: string): Effect.Effect<TaskInvoke | undefined>;
	}
>()("octopus/daemon/agents/TaskTools") {
	static readonly layer = Layer.effect(
		TaskTools,
		Effect.sync(() => {
			let chats: ChatTools | undefined;
			const leads = new Map<string, TaskInvoke>();
			return TaskTools.of({
				bindChats: (factory) => {
					chats = factory;
				},
				chat: (session) => chats?.(session),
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

export const localTargetFields = {
	providerInstanceId: Schema.optionalKey(Schema.String),
	environmentId: Schema.optionalKey(Schema.String),
	permission: Schema.optionalKey(Schema.Literals(["readOnly", "plan", "ask"])),
};
const taskId = Schema.String;
const requestId = Schema.String;
const definitions = [
	[
		"provider_capabilities",
		"List project-enabled local instances, authentication status, models and compatible reasoning efforts before choosing a target.",
		Schema.Struct({}),
	],
	[
		"delegate_task",
		"Delegate from this conversation. Use a distinct requestId per assignment and reuse only for retries. Inherit the provider unless explicitly directed. Use environmentId local and the exact providerInstanceId from provider_capabilities. Never change billing or account without user direction. Changing providers requires an explicit model. Set coordinate only when explicitly instructing this child to delegate. Shared access is for read-only Codex research or review of the current checkout. Implementations use isolated committed sources. For research or review of uncommitted work use isolation snapshot: the child gets its own checkout of the tracked changes as they are now, plus the untracked files named in include. A notIncluded reply lists work the child will not see.",
		Schema.Struct({
			requestId,
			...localTargetFields,
			prompt: Schema.String,
			agent: Schema.optionalKey(AgentKind),
			model: Schema.optionalKey(Schema.String),
			effort: Schema.optionalKey(Schema.String),
			isolation: Schema.optionalKey(Schema.Literals(["shared", "isolated", "snapshot"])),
			include: Schema.optionalKey(Schema.Array(Schema.String)),
			coordinate: Schema.optionalKey(Schema.Boolean),
			role: Schema.Literals(["implementation", "review", "research"]),
			dependsOn: Schema.optionalKey(Schema.Array(taskId)),
			sourceTaskId: Schema.optionalKey(taskId),
		}),
	],
	[
		"task_status",
		"Check one task or all tasks. silentMinutes means a working task has sent nothing for that long, and runningCommand whether it still runs a command.",
		Schema.Struct({ taskId: Schema.optionalKey(taskId) }),
	],
	[
		"task_wait",
		"Wait until a task finishes, pauses, needs input or times out.",
		Schema.Struct({ taskId, timeoutMs: Schema.optionalKey(Schema.Number) }),
	],
	["task_result", "Read a task's result.", Schema.Struct({ taskId })],
	[
		"task_message",
		"Send a follow-up to a task, for after its current turn. Reuse requestId only for retries.",
		Schema.Struct({ taskId, text: Schema.String, requestId }),
	],
	[
		"task_redirect",
		"Correct a working task during its current turn. The delivery in the reply is steered when the agent took it, queued when it waits, as during startup, an approval or for the next turn, uncertain when it may not have arrived, or notSent when the task ended first. Repeating a request can also show sent once it got its own turn. Never resend a queued or uncertain redirect. It does not answer approvals. Reuse requestId only for retries.",
		Schema.Struct({ taskId, text: Schema.String, requestId }),
	],
	[
		"task_retry",
		"Retry a failed or interrupted helper, or one you cancelled, in its existing checkout. Optionally say what to change. Retry failedDependents separately. Reuse requestId only for retries.",
		Schema.Struct({ taskId, requestId, text: Schema.optionalKey(Schema.String) }),
	],
	[
		"task_cancel",
		"Stop a helper and its delegated descendants unless a user-created task below it is active.",
		Schema.Struct({ taskId, requestId: Schema.optionalKey(requestId) }),
	],
	["task_list", "List this lead's tasks.", Schema.Struct({})],
] as const;

export const taskSpecs = definitions.map(([name, description, schema]) => ({
	name,
	description,
	inputSchema: { ...Schema.toJsonSchemaDocument(schema).schema, type: "object" as const, additionalProperties: false },
}));

// The same shape as a refusal from the orchestrator.
const toolRefusal = (code: TaskErrorCode, error: string) => ({
	success: false,
	text: JSON.stringify({ error, code, retryable: false }),
});
const toolFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));
export const callTask = Effect.fn("callTask")(
	function* (invoke: TaskInvoke, name: string, args: unknown) {
		const definition = definitions.find(([tool]) => tool === name);
		if (!definition || Option.isNone(Schema.decodeUnknownOption(definition[2], { onExcessProperty: "error" })(args)))
			return toolRefusal("invalidInput", "Unknown task tool or invalid arguments.");
		const text = yield* invoke(name, args);
		return { success: Option.isNone(toolFailure(text)), text };
	},
	Effect.catchCause((cause) =>
		Effect.logError("Task tool failed", cause).pipe(Effect.as(toolRefusal("internal", "Task tool failed."))),
	),
);
