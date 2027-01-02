import sessionAttachmentBackfill from "./migrations/20261126192017_sessionAttachmentBackfill/migration.sql" with {
	type: "text",
};
import sessionAttachment from "./migrations/20261126183115_sessionAttachment/migration.sql" with { type: "text" };
import workspaceFromFork from "./migrations/20261124201152_workspaceFromFork/migration.sql" with { type: "text" };
import pausedTaskLookup from "./migrations/20270102071026_pausedTaskLookup/migration.sql" with { type: "text" };
import providerBinding from "./migrations/20261213104702_providerBinding/migration.sql" with { type: "text" };
import sessionEffort from "./migrations/20261107172147_sessionEffort/migration.sql" with { type: "text" };
import projectTrust from "./migrations/20261107165335_projectTrust/migration.sql" with { type: "text" };
import threadTitles from "./migrations/20261212121751_threadTitles/migration.sql" with { type: "text" };
import handoffFrom from "./migrations/20270102093747_handoffFrom/migration.sql" with { type: "text" };
import projectKind from "./migrations/20270101171701_projectKind/migration.sql" with { type: "text" };
import sessionMode from "./migrations/20261124194508_sessionMode/migration.sql" with { type: "text" };
import taskJournal from "./migrations/20261212100258_taskJournal/migration.sql" with { type: "text" };
import taskLookups from "./migrations/20261212104815_taskLookups/migration.sql" with { type: "text" };
import limitPause from "./migrations/20270102070713_limitPause/migration.sql" with { type: "text" };
import decisions from "./migrations/20261213103018_decisions/migration.sql" with { type: "text" };
import taskInbox from "./migrations/20261218183421_taskInbox/migration.sql" with { type: "text" };
import tasks from "./migrations/20261212092213_tasks/migration.sql" with { type: "text" };
import init from "./migrations/20261107072057_init/migration.sql" with { type: "text" };
import { formatToMillis } from "drizzle-orm/migrator.utils";
import type { MigrationMeta } from "drizzle-orm/migrator";

// A compiled daemon has no migrations folder on disk, so the SQL is imported into the bundle.
// Add one line here per folder drizzle-kit generates; embeddedMigrations.test.ts fails if one is missing.
const migrationFiles = [
	{ name: "20261107072057_init", sql: init },
	{ name: "20261107165335_projectTrust", sql: projectTrust },
	{ name: "20261107172147_sessionEffort", sql: sessionEffort },
	{ name: "20261124194508_sessionMode", sql: sessionMode },
	{ name: "20261124201152_workspaceFromFork", sql: workspaceFromFork },
	{ name: "20261126183115_sessionAttachment", sql: sessionAttachment },
	{ name: "20261126192017_sessionAttachmentBackfill", sql: sessionAttachmentBackfill },
	{ name: "20261212092213_tasks", sql: tasks },
	{ name: "20261212100258_taskJournal", sql: taskJournal },
	{ name: "20261212104815_taskLookups", sql: taskLookups },
	{ name: "20261212121751_threadTitles", sql: threadTitles },
	{ name: "20261213103018_decisions", sql: decisions },
	{ name: "20261213104702_providerBinding", sql: providerBinding },
	{ name: "20261218183421_taskInbox", sql: taskInbox },
	{ name: "20270101171701_projectKind", sql: projectKind },
	{ name: "20270102070713_limitPause", sql: limitPause },
	{ name: "20270102071026_pausedTaskLookup", sql: pausedTaskLookup },
	{ name: "20270102093747_handoffFrom", sql: handoffFrom },
] as const;

// Mirrors drizzle's readMigrationFiles so hashes match migrations applied from the folder.
const toMigrationMeta = (file: { readonly name: string; readonly sql: string }): MigrationMeta => ({
	sql: file.sql.split("--> statement-breakpoint"),
	bps: true,
	folderMillis: formatToMillis(file.name.slice(0, 14)),
	hash: new Bun.CryptoHasher("sha256").update(file.sql).digest("hex"),
	name: file.name,
});

export const embeddedMigrations = (): Array<MigrationMeta> => migrationFiles.map(toMigrationMeta);
