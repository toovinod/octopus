import { AgentKind } from "./AgentSession.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

export const TaskRole = Schema.Literals(["implementation", "review", "research"]);
const requestId = Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)));
const optionalId = Schema.NullOr(Schema.String);
export const HandoffTarget = Schema.Struct({
	agent: AgentKind,
	model: Schema.String,
	workspace: Schema.optionalKey(Schema.Literals(["current", "isolated"])),
	include: Schema.optionalKey(
		Schema.Struct({
			objective: Schema.Boolean,
			progress: Schema.Boolean,
			files: Schema.Boolean,
			findings: Schema.Boolean,
			outstanding: Schema.Boolean,
		}),
	),
	instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))),
});
export const TaskInput = Schema.Struct({
	workspaceId: Schema.String,
	requestId,
	role: Schema.optionalKey(TaskRole),
	parentId: optionalId,
	dependsOn: Schema.Array(Schema.String),
	agent: AgentKind,
	model: Schema.String,
	prompt: Schema.String,
	team: Schema.optionalKey(
		Schema.Struct({
			agent: AgentKind,
			model: Schema.String,
		}),
	),
	isolated: Schema.Boolean,
	checkpoint: Schema.NullOr(Schema.Struct({ sessionId: Schema.String, messageId: Schema.String })),
});
export type TaskInput = typeof TaskInput.Type;
// What a snapshot of uncommitted work left out. Only the first untracked paths are listed.
export const SnapshotOmitted = Schema.Struct({
	untracked: Schema.Array(Schema.String),
	untrackedCount: Schema.Int,
	submodules: Schema.Array(Schema.String),
});
export const Task = Schema.Struct({
	...TaskInput.fields,
	providerInstanceId: Schema.optionalKey(Schema.String),
	providerAuthEpoch: Schema.optionalKey(Schema.Int),
	billing: Schema.optionalKey(Schema.Literals(["subscription", "apiKey"])),
	conversation: Schema.optionalKey(Schema.Boolean),
	effort: Schema.optionalKey(Schema.String),
	sharedRead: Schema.optionalKey(Schema.Boolean),
	// The commit this task's own checkout began from. A review covers exactly that commit.
	startCommit: Schema.optionalKey(Schema.String),
	// Set when a review of a fixed commit first completes. A later follow-up or retry never clears it.
	reviewed: Schema.optionalKey(Schema.Boolean),
	snapshot: Schema.optionalKey(
		Schema.Struct({ commit: Schema.String, workspaceId: Schema.String, include: Schema.Array(Schema.String) }),
	),
	// Uncommitted work that this task's checkout lacks, as found when it was delegated.
	notIncluded: Schema.optionalKey(
		Schema.Union([SnapshotOmitted, Schema.Struct({ changed: Schema.Array(Schema.String), changedCount: Schema.Int })]),
	),
	worktreeOutcome: Schema.optionalKey(Schema.NullOr(Schema.Literals(["integrated", "archived"]))),
	delegatedBySessionId: Schema.optionalKey(Schema.String),
	// Null or absent on a cancelled task means the user stopped it.
	cancelledBySessionId: Schema.optionalKey(optionalId),
	failedDependencyId: Schema.optionalKey(optionalId),
	limitResetsAt: Schema.optionalKey(optionalId),
	retryText: Schema.optionalKey(Schema.String),
	sourceTaskId: Schema.optionalKey(Schema.String),
	id: Schema.String,
	sessionId: optionalId,
	executionWorkspaceId: optionalId,
	status: Schema.Literals([
		"queued",
		"starting",
		"running",
		"awaitingApproval",
		// Its chat hit a usage limit. Not final: dependents wait, and the chat owns the reset time and the choice.
		"paused",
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
// Why a queued task has not started: a closed usage window, unfinished dependencies or the task that is using its checkout.
export const waitingFor = (
	task: Task,
	tasks: readonly Task[],
):
	| { readonly kind: "tasks" | "workspace"; readonly tasks: readonly Task[] }
	| { readonly kind: "limit"; readonly resetsAt: string }
	| null => {
	if (task.status !== "queued") return null;
	if (task.limitResetsAt) return { kind: "limit", resetsAt: task.limitResetsAt };
	const unfinished = tasks.filter((other) => task.dependsOn.includes(other.id) && other.status !== "completed");
	if (unfinished.length) return { kind: "tasks", tasks: unfinished };
	const checkout = (row: Task) => row.executionWorkspaceId ?? (row.isolated ? null : row.workspaceId);
	const workspaceId = task.sharedRead ? null : checkout(task);
	const holder = tasks.find(
		(other) =>
			workspaceId !== null &&
			checkout(other) === workspaceId &&
			["starting", "running", "awaitingApproval", "paused"].includes(other.status),
	);
	return holder ? { kind: "workspace", tasks: [holder] } : null;
};
// Why a task command was refused, for code to act on. The message is for the reader.
export const TaskErrorCode = Schema.Literals([
	// What it names does not exist, or not where the caller may look.
	"notFound",
	// A rule forbids it for this caller.
	"notAllowed",
	// The caller's view is old: a branch moved, or its own session or attempt ended. Read again first.
	"stale",
	// The task, branch or project is in a state that refuses it until something else changes.
	"conflict",
	// Other work holds what it needs, or a run has to get further first.
	"busy",
	// A provider or session it needs does not answer now.
	"unavailable",
	"invalidInput",
	// An earlier try may have taken effect. Inspect before sending anything again.
	"uncertain",
	// Octopus failed. Its log has the cause.
	"internal",
]);
export type TaskErrorCode = typeof TaskErrorCode.Type;
export class TaskError extends Schema.TaggedError<TaskError>()("TaskError", {
	code: TaskErrorCode,
	message: Schema.String,
}) {
	// Whether the same command, sent as a new request, can succeed later with nothing else changed.
	get retryable() {
		return this.code === "busy" || this.code === "unavailable";
	}
}
export const TaskEvent = Schema.Struct({
	id: Schema.String,
	taskId: Schema.String,
	attempt: Schema.Int,
	kind: Schema.String,
	at: Schema.String,
	detail: Schema.String,
});
export type TaskEvent = typeof TaskEvent.Type;
export const TaskUpdate = Schema.Struct({
	tasks: Schema.Array(Task),
	events: Schema.Array(TaskEvent),
	snapshot: Schema.Boolean,
});
export type TaskUpdate = typeof TaskUpdate.Type;
export const TaskContextUsage = Schema.Struct({
	contextTokens: Schema.Int,
	contextWindow: Schema.NullOr(Schema.Int),
});
export const TaskDiagnostics = Schema.Struct({
	runs: Schema.Array(
		Schema.Struct({
			usage: Schema.optional(Schema.NullOr(TaskContextUsage)),
			taskId: Schema.String,
			attempt: Schema.Int,
			status: Schema.String,
			sessionId: optionalId,
			workspaceId: optionalId,
			startedAt: Schema.String,
			updatedAt: Schema.String,
			result: Schema.String,
		}),
	),
	dispatches: Schema.Array(
		Schema.Struct({ attempt: Schema.Int, kind: Schema.String, status: Schema.String, count: Schema.Int }),
	),
});
export type TaskDiagnostics = typeof TaskDiagnostics.Type;
// A child result, a follow-up or a redirect addressed to a task that has not received it yet.
export const TaskDelivery = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literals(["result", "message", "redirect"]),
	sender: Schema.NullOr(Schema.String),
	completionId: Schema.NullOr(Schema.String),
	status: Schema.Literals(["pending", "dispatching", "retained", "uncertain"]),
	generation: Schema.NullOr(Schema.String),
	createdAt: Schema.String,
});
export type TaskDelivery = typeof TaskDelivery.Type;
// What an integration would apply now, and whether its newest review covers it. No review leaves `review` null.
export const TaskIntegration = Schema.Struct({
	source: Schema.String,
	target: Schema.String,
	review: Schema.NullOr(Schema.Struct({ state: Schema.Literals(["current", "stale"]), commit: Schema.String })),
});
export type TaskIntegration = typeof TaskIntegration.Type;
// Sent as the text of an integrate action. Integration is refused if either branch moved from `expected`.
export const IntegrateOptions = Schema.Struct({
	expected: Schema.optionalKey(Schema.Struct({ source: Schema.String, target: Schema.String })),
	acceptStaleReview: Schema.optionalKey(Schema.Boolean),
});
export class TaskRpcs extends RpcGroup.make(
	Rpc.make("createTask", { payload: TaskInput, success: Task, error: TaskError }),
	Rpc.make("taskDiagnostics", {
		payload: { id: Schema.String, before: Schema.NullOr(Schema.Int) },
		success: TaskDiagnostics,
		error: TaskError,
	}),
	Rpc.make("taskInbox", {
		payload: { taskId: Schema.String },
		success: Schema.Array(TaskDelivery),
		error: TaskError,
	}),
	Rpc.make("resolveDelivery", {
		payload: { id: Schema.String, action: Schema.Literals(["resend", "dismiss"]) },
		success: Schema.Void,
		error: TaskError,
	}),
	Rpc.make("taskIntegration", { payload: { id: Schema.String }, success: TaskIntegration, error: TaskError }),
	Rpc.make("taskOrigin", {
		payload: { sessionId: Schema.String },
		success: Schema.NullOr(Schema.Struct({ workspaceId: Schema.String, taskId: Schema.String, attempt: Schema.Int })),
		error: TaskError,
	}),
	Rpc.make("watchTasks", {
		payload: { workspaceId: Schema.String },
		success: TaskUpdate,
		error: TaskError,
		stream: true,
	}),
	Rpc.make("listTasks", { payload: { workspaceId: Schema.String }, success: Schema.Array(Task), error: TaskError }),
	Rpc.make("controlTask", {
		payload: {
			id: Schema.String,
			requestId,
			action: Schema.Literals([
				"resolve",
				"archive",
				"cancel",
				"retry",
				"message",
				"redirect",
				"integrate",
				"conflicts",
				"handoff",
				"delegate",
				"review",
			]),
			text: Schema.String,
		},
		success: Schema.String,
		error: TaskError,
	}),
) {}
