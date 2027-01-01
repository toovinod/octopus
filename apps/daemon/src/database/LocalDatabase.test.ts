import { agentSession, project, sessionAttachment, sessionEvent, workspace } from "./schema.ts";
import { DATABASE_FILE_NAME, LocalDatabase, runMigrations } from "./LocalDatabase.ts";
import { openDecisions } from "../orchestration/DecisionStore.ts";
import { testDaemonConfig } from "../testing/testDaemonConfig.ts";
import { embeddedMigrations } from "./embeddedMigrations.ts";
import { LaunchKey } from "@repo/contracts/OrchestrationV2";
import { Effect, FileSystem, Layer, Schema } from "effect";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { join } from "node:path";

const withDatabase = <A, E>(program: Effect.Effect<A, E, LocalDatabase>, dataDir: string) =>
	program.pipe(Effect.provide(LocalDatabase.layer.pipe(Layer.provide([testDaemonConfig(dataDir), BunServices.layer]))));

const run = <A, E>(program: (dataDir: string) => Effect.Effect<A, E, FileSystem.FileSystem>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return yield* program(yield* fs.makeTempDirectoryScoped());
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

// A migration after every real one, as a future drizzle-kit migration would be.
const extraMigration = (name: string, statement: string): MigrationMeta => ({
	sql: [statement],
	bps: true,
	folderMillis: Number.MAX_SAFE_INTEGER,
	hash: name,
	name,
});

// Straight on the file, without the layer's own migrations.
const onFile = <A, E>(dataDir: string, program: Effect.Effect<A, E, SqliteClient.SqliteClient>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		yield* fs.makeDirectory(dataDir, { recursive: true });
		return yield* program.pipe(Effect.provide(SqliteClient.layer({ filename: join(dataDir, DATABASE_FILE_NAME) })));
	});

describe("LocalDatabase", () => {
	test("folder project migration preserves existing Git projects on reopen", async () => {
		await run((dataDir) =>
			Effect.gen(function* () {
				yield* onFile(
					dataDir,
					Effect.gen(function* () {
						const migrations = embeddedMigrations();
						yield* runMigrations(
							migrations.slice(
								0,
								migrations.findIndex((m) => m.name.endsWith("_projectKind")),
							),
						);
						const client = yield* SqliteClient.SqliteClient;
						yield* client`INSERT INTO project(id,name,path,defaultBranch,createdAt) VALUES('p','repo','/repo','main',''),('q','other','/other','dev','')`;
					}),
				);
				const read = LocalDatabase.use((database) =>
					database.query((db) => db.select().from(project).orderBy(project.id)),
				);
				const rows = yield* withDatabase(read, dataDir);
				expect(rows.map((row) => row.kind)).toEqual(["git", "git"]);
				expect(yield* withDatabase(read, dataDir)).toEqual(rows);
			}),
		);
	});
	test("recovers a lost acknowledgement, fences stale claims and rebuilds the projection", async () => {
		await run((dataDir) =>
			Effect.gen(function* () {
				const { command, accepted, claim, launch } = yield* withDatabase(
					Effect.gen(function* () {
						const db = yield* LocalDatabase;
						yield* db.sql`INSERT INTO project(id,name,path,defaultBranch,createdAt) VALUES('p','repo','/repo','main','')`;
						const store = yield* openDecisions;
						const { environment } = yield* store.protocol(2);
						const command = {
							version: 2,
							environment,
							projectId: "p",
							requestId: "key",
							expectedRevision: 0,
							label: "first",
						};
						const launch = Schema.decodeUnknownSync(LaunchKey)({
							origin: environment,
							operation: "launch",
							attemptId: "one",
							bindingRef: "binding",
							digest: "0".repeat(64),
							policyRevision: 1,
						});
						expect(yield* store.holdLaunch(launch)).toBe("held");
						const accepted = yield* store.accept(command);
						expect(accepted.state).toBe("accepted");
						const claim = yield* store.claim;
						if (!claim) throw new Error("Missing claim");
						return { command, accepted, claim, launch };
					}),
					dataDir,
				);
				yield* withDatabase(
					Effect.gen(function* () {
						const old = yield* openDecisions;
						expect(yield* old.holdLaunch(launch)).toBe("held");
						expect((yield* Effect.flip(old.holdLaunch({ ...launch, policyRevision: 2 }))).code).toBe("KeyConflict");
						expect(yield* old.accept(command)).toEqual({ ...accepted, state: "applied" });
						expect((yield* Effect.flip(old.apply(claim))).code).toBe("Fenced");
						const db = yield* LocalDatabase;
						yield* db.sql`UPDATE decision_snapshot SET label='corrupt'`;
						const next = yield* openDecisions;
						expect((yield* next.projection(command)).label).toBe("first");
						expect((yield* Effect.flip(old.accept({ ...command, requestId: "stale", expectedRevision: 1 }))).code).toBe(
							"Fenced",
						);
						const uncertain = { ...command, requestId: "second", expectedRevision: 1, label: null };
						yield* next.accept(uncertain);
						yield* db.sql`UPDATE decision_effect SET state='sending' WHERE state='pending'`;
						const restarted = yield* openDecisions;
						expect((yield* restarted.read(uncertain)).state).toBe("uncertain");
						expect((yield* restarted.projection(command)).uncertain).toBe(1);
						expect(yield* restarted.claim).toBeUndefined();
					}),
					dataDir,
				);
			}),
		);
	});

	test("migrates a new file with WAL, NORMAL sync, foreign keys and a 5 second busy timeout", async () => {
		const pragmas = await run((dataDir) =>
			withDatabase(
				LocalDatabase.use((database) =>
					database.query((db) =>
						Effect.all([
							db.get<{ journal_mode: string }>(sql`PRAGMA journal_mode`),
							db.get<{ synchronous: number }>(sql`PRAGMA synchronous`),
							db.get<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`),
							db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`),
							db.select().from(project),
						]),
					),
				),
				dataDir,
			),
		);
		expect(pragmas).toEqual([{ journal_mode: "wal" }, { synchronous: 1 }, { foreign_keys: 1 }, { timeout: 5000 }, []]);
	});

	test("reopening an existing file applies no migration twice", async () => {
		const rows = await run((dataDir) =>
			Effect.gen(function* () {
				const insert = LocalDatabase.use((database) =>
					database.query((db) =>
						db.insert(project).values({
							id: "p1",
							name: "repo",
							path: "/repo",
							defaultBranch: "main",
							createdAt: "2026-01-01T00:00:00.000Z",
						}),
					),
				);
				yield* withDatabase(insert, dataDir);
				return yield* withDatabase(
					LocalDatabase.use((database) => database.query((db) => db.select().from(project))),
					dataDir,
				);
			}),
		);
		expect(rows.map((row) => row.id)).toEqual(["p1"]);
	});

	test("keeps the data dir and database files private to the user", async () => {
		const modes = await run((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const freshDir = join(tempDir, "fresh");
				const openDir = join(tempDir, "open");
				yield* fs.makeDirectory(openDir, { mode: 0o755 });
				yield* fs.chmod(openDir, 0o755);
				const modeOf = (path: string) => Effect.map(fs.stat(path), (info) => info.mode & 0o777);
				const modesIn = (dataDir: string) =>
					Effect.all([
						modeOf(dataDir),
						modeOf(join(dataDir, DATABASE_FILE_NAME)),
						modeOf(join(dataDir, `${DATABASE_FILE_NAME}-wal`)),
						modeOf(join(dataDir, `${DATABASE_FILE_NAME}-shm`)),
					]);
				return yield* Effect.all([withDatabase(modesIn(freshDir), freshDir), withDatabase(modesIn(openDir), openDir)]);
			}),
		);
		expect(modes).toEqual([
			[0o700, 0o600, 0o600, 0o600],
			[0o700, 0o600, 0o600, 0o600],
		]);
	});

	test("a migration that rebuilds a parent table keeps its child rows", async () => {
		const workspaceColumns =
			"`id`, `projectId`, `name`, `kind`, `path`, `branch`, `baseBranch`, `status`, `pullRequestUrl`, `fromFork`, `createdAt`, `archivedAt`";
		// What drizzle-kit writes to change a column: a new table, a copy, then DROP TABLE on the old one.
		const rebuild: MigrationMeta = {
			sql: [
				"PRAGMA foreign_keys=OFF;",
				"CREATE TABLE `__new_workspace` (`id` text PRIMARY KEY, `projectId` text NOT NULL REFERENCES `project`(`id`) ON DELETE CASCADE, `name` text NOT NULL, `kind` text NOT NULL, `path` text NOT NULL, `branch` text NOT NULL, `baseBranch` text NOT NULL, `status` text NOT NULL, `pullRequestUrl` text, `fromFork` integer DEFAULT false NOT NULL, `createdAt` text NOT NULL, `archivedAt` text);",
				`INSERT INTO \`__new_workspace\` SELECT ${workspaceColumns} FROM \`workspace\`;`,
				"DROP TABLE `workspace`;",
				"ALTER TABLE `__new_workspace` RENAME TO `workspace`;",
				"PRAGMA foreign_keys=ON;",
			],
			bps: true,
			folderMillis: Number.MAX_SAFE_INTEGER,
			hash: "rebuild",
			name: "rebuild",
		};
		const counts = await run((dataDir) =>
			Effect.gen(function* () {
				const createdAt = "2026-01-01T00:00:00.000Z";
				yield* withDatabase(
					LocalDatabase.use((database) =>
						database.query((db) =>
							Effect.all([
								db.insert(project).values({ id: "p1", name: "repo", path: "/repo", defaultBranch: "main", createdAt }),
								db.insert(workspace).values({
									id: "w1",
									projectId: "p1",
									name: "repo",
									kind: "inPlace",
									path: "/repo",
									branch: "main",
									baseBranch: "main",
									status: "active",
									createdAt,
								}),
								db.insert(agentSession).values({
									id: "s1",
									workspaceId: "w1",
									agent: "codex",
									model: "gpt",
									authMode: "subscription",
									status: "idle",
									createdAt,
									updatedAt: createdAt,
								}),
								db.insert(sessionEvent).values({
									id: "e1",
									sessionId: "s1",
									sequence: 0,
									type: "user.message",
									payload: {},
									createdAt,
								}),
							]),
						),
					),
					dataDir,
				);
				yield* runMigrations([...embeddedMigrations(), rebuild]).pipe(
					Effect.provide(SqliteClient.layer({ filename: join(dataDir, DATABASE_FILE_NAME) })),
				);
				return yield* onFile(
					dataDir,
					Effect.gen(function* () {
						const client = yield* SqliteClient.SqliteClient;
						const incompatible = yield* Effect.flip(runMigrations(embeddedMigrations()));
						expect(incompatible._tag).toBe("IncompatibleDatabase");
						return yield* Effect.all([
							client`SELECT count(*) AS rows FROM agentSession`,
							client`SELECT count(*) AS rows FROM sessionEvent`,
						]);
					}),
				);
			}),
		);
		expect(counts).toEqual([[{ rows: 1 }], [{ rows: 1 }]]);
	});

	test("rolls back a migration that leaves a row pointing at a missing parent, and fails startup", async () => {
		const orphaning = extraMigration(
			"orphaning",
			"INSERT INTO `agentSession` (`id`, `workspaceId`, `agent`, `model`, `authMode`, `status`, `createdAt`, `updatedAt`) VALUES ('s1', 'missing', 'codex', 'gpt', 'subscription', 'idle', '', '');",
		);
		const result = await run((dataDir) =>
			onFile(
				dataDir,
				Effect.gen(function* () {
					yield* runMigrations(embeddedMigrations());
					const error = yield* Effect.flip(runMigrations([...embeddedMigrations(), orphaning]));
					const client = yield* SqliteClient.SqliteClient;
					return {
						error,
						sessions: yield* client`SELECT id FROM agentSession`,
						recorded: yield* client`SELECT name FROM __drizzle_migrations WHERE name = 'orphaning'`,
					};
				}),
			),
		);
		expect(result.error._tag).toBe("DatabaseIntegrityError");
		expect(result.error.message).toContain("agentSession");
		expect(result.sessions).toEqual([]);
		expect(result.recorded).toEqual([]);
	});

	test("starts with orphan rows that were there before the migration, and keeps them", async () => {
		const harmless = extraMigration("harmless", "CREATE TABLE `harmless` (`id` text PRIMARY KEY);");
		const sessions = await run((dataDir) =>
			onFile(
				dataDir,
				Effect.gen(function* () {
					yield* runMigrations(embeddedMigrations());
					const client = yield* SqliteClient.SqliteClient;
					// As written by a version that ran without foreign keys.
					yield* client`PRAGMA foreign_keys = OFF`;
					yield* client`INSERT INTO agentSession (id, workspaceId, agent, model, authMode, status, createdAt, updatedAt) VALUES ('s1', 'missing', 'codex', 'gpt', 'subscription', 'idle', '', '')`;
					yield* runMigrations([...embeddedMigrations(), harmless]);
					return yield* client`SELECT id FROM agentSession`;
				}),
			),
		);
		expect(sessions).toEqual([{ id: "s1" }]);
	});

	test("titles older threads from their first prompt without changing recency or custom names", async () => {
		const migrations = embeddedMigrations();
		const rows = await run((dataDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				yield* fs.makeDirectory(dataDir, { recursive: true });
				return yield* Effect.gen(function* () {
					yield* runMigrations(
						migrations.slice(
							0,
							migrations.findIndex((m) => m.name === "20261212121751_threadTitles"),
						),
					);
					const client = yield* SqliteClient.SqliteClient;
					yield* client`INSERT INTO project (id, name, path, defaultBranch, createdAt) VALUES ('p', 'repo', '/repo', 'main', '')`;
					yield* client`INSERT INTO workspace (id, projectId, name, kind, path, branch, baseBranch, status, createdAt) VALUES ('w', 'p', 'repo', 'inPlace', '/repo', 'main', 'main', 'active', '')`;
					for (const [id, body] of Object.entries({
						a: "  Fix parser\r\nContext",
						b: "Ignore",
						c: "🐙".repeat(80),
						d: "",
						e: "You lead an Octopus team. Instructions",
						f: "bad",
					})) {
						const payload = id === "f" ? "{" : JSON.stringify({ text: body });
						yield* client`INSERT INTO agentSession (id, workspaceId, agent, model, authMode, status, createdAt, updatedAt, title) VALUES (${id}, 'w', 'codex', 'gpt', 'subscription', 'idle', '', 'old', ${id === "b" ? "Mine" : null})`;
						yield* client`INSERT INTO sessionEvent (id, sessionId, sequence, type, payload, createdAt) VALUES (${id}, ${id}, 0, 'user.message', ${payload}, '')`;
						yield* client`INSERT INTO sessionEvent (id, sessionId, sequence, type, payload, createdAt) VALUES (${id + "2"}, ${id}, 1, 'user.message', '{"text":"later"}', '')`;
					}
					yield* runMigrations(migrations);
					return yield* client`SELECT title, updatedAt FROM agentSession ORDER BY id`;
				}).pipe(Effect.provide(SqliteClient.layer({ filename: join(dataDir, DATABASE_FILE_NAME) })));
			}),
		);
		expect(rows).toEqual(
			["Fix parser", "Mine", "🐙".repeat(71) + "…", null, null, null].map((title) => ({ title, updatedAt: "old" })),
		);
	});

	test("lists the images of messages sent before the attachment lookup existed, past a corrupt one", async () => {
		const migrations = embeddedMigrations();
		const before = migrations.slice(
			0,
			migrations.findIndex(({ name }) => name === "20261126183115_sessionAttachment"),
		);
		const rows = await run((dataDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				yield* fs.makeDirectory(dataDir, { recursive: true });
				yield* Effect.gen(function* () {
					yield* runMigrations(before);
					const client = yield* SqliteClient.SqliteClient;
					const message = JSON.stringify({
						type: "user.message",
						itemId: "u1",
						text: "look",
						attachments: [
							{ id: "a1", mediaType: "image/png" },
							{ id: "a2", mediaType: "image/jpeg" },
						],
					});
					yield* client`INSERT INTO project (id, name, path, defaultBranch, createdAt) VALUES ('p1', 'repo', '/repo', 'main', '')`;
					yield* client`INSERT INTO workspace (id, projectId, name, kind, path, branch, baseBranch, status, createdAt) VALUES ('w1', 'p1', 'repo', 'inPlace', '/repo', 'main', 'main', 'active', '')`;
					yield* client`INSERT INTO agentSession (id, workspaceId, agent, model, authMode, status, createdAt, updatedAt) VALUES ('s1', 'w1', 'codex', 'gpt', 'subscription', 'idle', '', '')`;
					yield* client`INSERT INTO sessionEvent (id, sessionId, sequence, type, payload, createdAt) VALUES ('e1', 's1', 0, 'user.message', ${message}, '')`;
					// A row a crash cut short must not stop the upgrade.
					yield* client`INSERT INTO sessionEvent (id, sessionId, sequence, type, payload, createdAt) VALUES ('e2', 's1', 1, 'user.message', '{"type":"user.mess', '')`;
				}).pipe(Effect.provide(SqliteClient.layer({ filename: join(dataDir, DATABASE_FILE_NAME) })));
				return yield* withDatabase(
					LocalDatabase.use((database) =>
						database.query((db) => db.select().from(sessionAttachment).orderBy(sessionAttachment.id)),
					),
					dataDir,
				);
			}),
		);
		expect(rows).toEqual([
			{ id: "a1", sessionId: "s1", mediaType: "image/png" },
			{ id: "a2", sessionId: "s1", mediaType: "image/jpeg" },
		]);
	});

	test("refreshes the planner's statistics on open, since the daemon is often killed before it shuts down", async () => {
		const analyzed = await run((dataDir) =>
			Effect.gen(function* () {
				yield* onFile(
					dataDir,
					Effect.gen(function* () {
						yield* runMigrations(embeddedMigrations());
						const client = yield* SqliteClient.SqliteClient;
						yield* client`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 2000) INSERT INTO project (id, name, path, defaultBranch, createdAt) SELECT 'p' || value, 'repo', '/repo/' || value, 'main', '' FROM n`;
					}),
				);
				return yield* withDatabase(
					LocalDatabase.use((database) =>
						database.query((db) => db.all<{ tbl: string }>(sql`SELECT tbl FROM sqlite_stat1 WHERE tbl = 'project'`)),
					),
					dataDir,
				);
			}),
		);
		expect(analyzed.length).toBeGreaterThan(0);
	});
});
