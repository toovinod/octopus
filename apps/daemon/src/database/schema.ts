import { AgentAuthMode, AgentKind, AgentMode, AgentSessionStatus, type LimitPause } from "@repo/contracts/AgentSession";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { WorkspaceKind, WorkspaceStatus } from "@repo/contracts/Workspace";
import type { ChatAgent } from "@repo/contracts/AgentEvent";
import { ScriptRunKind } from "@repo/contracts/ScriptRun";
import { JobStatus } from "@repo/contracts/JobStatus";
import { ProjectKind } from "@repo/contracts/Project";
import { sql } from "drizzle-orm";

export const project = sqliteTable(
	"project",
	{
		id: text().primaryKey(),
		name: text().notNull(),
		path: text().notNull(),
		kind: text({ enum: ProjectKind.literals }).notNull().default("git"),
		defaultBranch: text().notNull(),
		setupScript: text(),
		runScript: text(),
		// Only a trusted project's own agent settings load, because they can add hooks and allow rules.
		trusted: integer({ mode: "boolean" }).notNull().default(false),
		createdAt: text().notNull(),
	},
	(table) => [uniqueIndex("projectPathUnique").on(table.path)],
);

export const workspace = sqliteTable(
	"workspace",
	{
		id: text().primaryKey(),
		// Removing a project with active workspaces is refused in ProjectService.
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		name: text().notNull(),
		kind: text({ enum: WorkspaceKind.literals }).notNull(),
		path: text().notNull(),
		branch: text().notNull(),
		baseBranch: text().notNull(),
		status: text({ enum: WorkspaceStatus.literals }).notNull(),
		pullRequestUrl: text(),
		// A pull request from a fork: anyone on GitHub can write its code, so it never gets the project's trust.
		fromFork: integer({ mode: "boolean" }).notNull().default(false),
		createdAt: text().notNull(),
		archivedAt: text(),
	},
	(table) => [
		index("workspaceProjectIdIndex").on(table.projectId),
		// Two active workspaces must never share a folder, including in-place ones.
		uniqueIndex("workspaceActivePathUnique").on(table.path).where(sql`${table.status} = 'active'`),
	],
);

export const agentSession = sqliteTable(
	"agentSession",
	{
		id: text().primaryKey(),
		workspaceId: text()
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		agent: text({ enum: AgentKind.literals }).notNull(),
		model: text().notNull(),
		nativeSessionId: text(),
		authMode: text({ enum: AgentAuthMode.literals }).notNull(),
		providerInstanceId: text(),
		providerAuthEpoch: integer(),
		status: text({ enum: AgentSessionStatus.literals }).notNull(),
		effort: text(),
		// Null on sessions made before modes existed: they keep the agent's default mode.
		mode: text({ enum: AgentMode.literals }),
		title: text(),
		limitPause: text({ mode: "json" }).$type<LimitPause>(),
		// The agent and model that got the last message. Null on sessions from before this existed, until a message or a
		// switch.
		workedBy: text({ mode: "json" }).$type<ChatAgent>(),
		createdAt: text().notNull(),
		updatedAt: text().notNull(),
	},
	(table) => [index("agentSessionWorkspaceIdIndex").on(table.workspaceId)],
);

export const sessionEvent = sqliteTable(
	"sessionEvent",
	{
		id: text().primaryKey(),
		sessionId: text()
			.notNull()
			.references(() => agentSession.id, { onDelete: "cascade" }),
		// Per session, monotonic and gapless for stored events.
		sequence: integer().notNull(),
		type: text().notNull(),
		payload: text({ mode: "json" }).notNull(),
		createdAt: text().notNull(),
	},
	// Also serves `WHERE sessionId = ? AND sequence > ? ORDER BY sequence LIMIT ?`.
	(table) => [uniqueIndex("sessionEventSessionSequenceUnique").on(table.sessionId, table.sequence)],
);

// Each image a user message sent, so fetching one is a single lookup instead of a scan of the chat.
export const sessionAttachment = sqliteTable(
	"sessionAttachment",
	{
		id: text().primaryKey(),
		sessionId: text()
			.notNull()
			.references(() => agentSession.id, { onDelete: "cascade" }),
		mediaType: text().notNull(),
	},
	(table) => [index("sessionAttachmentSessionIdIndex").on(table.sessionId)],
);

export const scriptRun = sqliteTable(
	"scriptRun",
	{
		id: text().primaryKey(),
		workspaceId: text()
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		kind: text({ enum: ScriptRunKind.literals }).notNull(),
		// Only transitionJob decides the next status, attempts and lastError.
		status: text({ enum: JobStatus.literals }).notNull(),
		attempts: integer().notNull().default(0),
		lastError: text(),
		exitCode: integer(),
		createdAt: text().notNull(),
		updatedAt: text().notNull(),
		startedAt: text(),
		finishedAt: text(),
	},
	(table) => [index("scriptRunWorkspaceIdIndex").on(table.workspaceId), index("scriptRunStatusIndex").on(table.status)],
);

export const setting = sqliteTable("setting", {
	key: text().primaryKey(),
	value: text({ mode: "json" }).notNull(),
});

export const task = sqliteTable(
	"task",
	{
		id: text().primaryKey(),
		workspaceId: text()
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		status: text().notNull(),
		state: text({ mode: "json" }).notNull(),
	},
	(table) => [
		index("taskWorkspace").on(table.workspaceId),
		index("taskStatus").on(table.status),
		index("taskParentLookup").on(sql`json_extract(${table.state}, '$.parentId')`, table.id),
		index("taskLiveSessionLookup")
			.on(sql`json_extract(${table.state}, '$.sessionId')`)
			.where(sql`${table.status} in ('starting','running','awaitingApproval','paused')`),
	],
);

export const taskEvent = sqliteTable(
	"taskEvent",
	{
		sequence: integer().primaryKey({ autoIncrement: true }),
		workspaceId: text()
			.notNull()
			.references(() => workspace.id, { onDelete: "cascade" }),
		taskId: text().notNull(),
		attempt: integer().notNull(),
		kind: text().notNull(),
		at: text().notNull(),
		detail: text().notNull(),
		state: text({ mode: "json" }).notNull(),
	},
	(table) => [
		index("taskEventWorkspace").on(table.workspaceId, table.sequence),
		index("taskEventLatest").on(table.taskId, table.sequence),
	],
);

export const taskRun = sqliteTable(
	"taskRun",
	{
		taskId: text()
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		attempt: integer().notNull(),
		sessionId: text(),
		workspaceId: text(),
		status: text().notNull(),
		startedAt: text().notNull(),
		updatedAt: text().notNull(),
		result: text().notNull(),
	},
	(table) => [uniqueIndex("taskAttempt").on(table.taskId, table.attempt), index("taskSession").on(table.sessionId)],
);

export const taskEffect = sqliteTable(
	"taskEffect",
	{
		id: text().primaryKey(),
		taskId: text()
			.notNull()
			.references(() => task.id, { onDelete: "cascade" }),
		attempt: integer().notNull(),
		kind: text().notNull(),
		sender: text(),
		body: text().notNull(),
		status: text().notNull(),
		createdAt: text().notNull(),
		// One delivered result per child completion, so a repeated finish cannot queue it twice.
		completionId: text(),
		// The wake that claimed this row. A restart finds that wake in the lead's history or reports it uncertain.
		generation: text(),
	},
	(table) => [
		index("taskEffectPending").on(table.taskId, table.attempt, table.status),
		uniqueIndex("taskEffectCompletion").on(table.taskId, table.completionId),
	],
);

export const taskReceipt = sqliteTable("taskReceipt", {
	id: text().primaryKey(),
	workspaceId: text()
		.notNull()
		.references(() => workspace.id, { onDelete: "cascade" }),
	fingerprint: text().notNull(),
	response: text(),
	createdAt: text().notNull(),
});

// One execution environment per local data root. A new daemon fences the previous writer.
export const decisionOwner = sqliteTable("decision_owner", {
	slot: integer().primaryKey(),
	environment: text().notNull(),
	epoch: integer().notNull(),
});

export const decisionEvent = sqliteTable(
	"decision_event",
	{
		cursor: integer().primaryKey({ autoIncrement: true }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		revision: integer().notNull(),
		commandId: text().notNull().unique(),
		actor: text().notNull(),
		operation: text().notNull(),
		requestId: text().notNull(),
		digest: text().notNull(),
		label: text(),
		createdAt: integer().notNull(),
	},
	(t) => [
		uniqueIndex("decisionRevision").on(t.projectId, t.revision),
		uniqueIndex("decisionKey").on(t.actor, t.operation, t.requestId),
	],
);

export const decisionSnapshot = sqliteTable("decision_snapshot", {
	projectId: text()
		.primaryKey()
		.references(() => project.id, { onDelete: "cascade" }),
	revision: integer().notNull(),
	cursor: integer().notNull(),
	label: text(),
});

export const decisionEffect = sqliteTable(
	"decision_effect",
	{
		id: text().primaryKey(),
		cursor: integer()
			.notNull()
			.unique()
			.references(() => decisionEvent.cursor, { onDelete: "cascade" }),
		state: text({ enum: ["pending", "claimed", "sending", "uncertain", "applied"] }).notNull(),
		generation: integer().notNull().default(0),
		owner: integer(),
		due: integer().notNull(),
	},
	(t) => [index("decisionDue").on(t.state, t.due)],
);

export const launchReceipt = sqliteTable(
	"launch_receipt",
	{
		origin: text().notNull(),
		operation: text().notNull(),
		digest: text().notNull(),
		bindingRef: text().notNull(),
		policyRevision: integer().notNull(),
		attemptId: text().notNull(),
		state: text({ enum: ["held", "accepted", "rejected", "stopped"] }).notNull(),
	},
	(t) => [uniqueIndex("launchScope").on(t.origin, t.operation)],
);
