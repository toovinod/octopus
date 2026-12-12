import { AgentAuthMode, AgentKind, AgentMode, AgentSessionStatus } from "@repo/contracts/AgentSession";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { WorkspaceKind, WorkspaceStatus } from "@repo/contracts/Workspace";
import { ScriptRunKind } from "@repo/contracts/ScriptRun";
import { JobStatus } from "@repo/contracts/JobStatus";
import { sql } from "drizzle-orm";

export const project = sqliteTable(
	"project",
	{
		id: text().primaryKey(),
		name: text().notNull(),
		path: text().notNull(),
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
		status: text({ enum: AgentSessionStatus.literals }).notNull(),
		effort: text(),
		// Null on sessions made before modes existed: they keep the agent's default mode.
		mode: text({ enum: AgentMode.literals }),
		title: text(),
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
		index("taskActiveSessionLookup")
			.on(sql`json_extract(${table.state}, '$.sessionId')`)
			.where(sql`${table.status} in ('starting','running','awaitingApproval')`),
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
	},
	(table) => [index("taskEffectPending").on(table.taskId, table.attempt, table.status)],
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
