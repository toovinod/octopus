import { AgentKind } from "./AgentSession.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

const optionalId = Schema.NullOr(Schema.String);
export const TaskInput = Schema.Struct({
	workspaceId: Schema.String,
	parentId: optionalId,
	dependsOn: Schema.Array(Schema.String),
	agent: AgentKind,
	model: Schema.String,
	prompt: Schema.String,
	team: Schema.optionalKey(Schema.Struct({ agent: AgentKind, model: Schema.String })),
	isolated: Schema.Boolean,
	checkpoint: Schema.NullOr(Schema.Struct({ sessionId: Schema.String, messageId: Schema.String })),
});
export type TaskInput = typeof TaskInput.Type;
export const Task = Schema.Struct({
	...TaskInput.fields,
	id: Schema.String,
	sessionId: optionalId,
	executionWorkspaceId: optionalId,
	status: Schema.Literals([
		"queued",
		"starting",
		"running",
		"awaitingApproval",
		"completed",
		"failed",
		"interrupted",
		"cancelled",
		"blocked",
	]),
	result: Schema.String,
	messages: Schema.Array(Schema.String),
	attempt: Schema.Int,
	updatedAt: Schema.String,
});
export type Task = typeof Task.Type;
export class TaskError extends Schema.TaggedError<TaskError>()("TaskError", { message: Schema.String }) {}
export class TaskRpcs extends RpcGroup.make(
	Rpc.make("createTask", { payload: TaskInput, success: Task, error: TaskError }),
	Rpc.make("listTasks", { payload: { workspaceId: Schema.String }, success: Schema.Array(Task), error: TaskError }),
	Rpc.make("controlTask", {
		payload: {
			id: Schema.String,
			action: Schema.Literals(["cancel", "retry", "message", "integrate", "conflicts", "handoff", "delegate"]),
			text: Schema.String,
		},
		success: Schema.String,
		error: TaskError,
	}),
) {}
