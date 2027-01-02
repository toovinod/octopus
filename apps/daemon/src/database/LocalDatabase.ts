import { Context, Duration, Effect, FileSystem, Layer, Schema } from "effect";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import * as SQLiteBunDrizzle from "drizzle-orm/effect-sqlite-bun";
import { embeddedMigrations } from "./embeddedMigrations.ts";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { DaemonConfig } from "../config/DaemonConfig.ts";
import { migrate } from "drizzle-orm/sqlite-core/effect";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { SqlError } from "effect/sql/SqlError";
import { join } from "node:path";

export type LocalDrizzle = SQLiteBunDrizzle.EffectSQLiteBunDatabase;

type DriverError = EffectDrizzleQueryError | SqlError;

// Drizzle wraps the driver's error in one whose message holds the query's values, such as a prompt.
const withoutValues = (error: DriverError) => (error instanceof SqlError ? error : error.cause);

export class LocalDatabaseError extends Schema.TaggedError<LocalDatabaseError>()("LocalDatabaseError", {
	// A busy or locked database is retryable. Everything else is permanent.
	retryable: Schema.Boolean,
	cause: Schema.Defect(),
}) {}

export class DatabaseIntegrityError extends Schema.TaggedError<DatabaseIntegrityError>()("DatabaseIntegrityError", {
	// The tables a migration would have left with rows whose parent row is missing.
	tables: Schema.Array(Schema.String),
}) {
	override get message() {
		return `A database update would have left rows in ${this.tables.join(", ")} pointing at rows that do not exist, so Octopus undid it and did not start. Your data is as it was before the update. Go back to the previous version of Octopus and report this.`;
	}
}

export class IncompatibleDatabase extends Schema.TaggedError<IncompatibleDatabase>()("IncompatibleDatabase", {}) {}

export const DATABASE_FILE_NAME = "octopus.db";

export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

// SQLite creates the -wal and -shm files with the process umask; only the owner may read them.
const restrictDatabaseFiles = Effect.gen(function* () {
	const { dataDir } = yield* DaemonConfig;
	const fs = yield* FileSystem.FileSystem;
	for (const suffix of ["", "-wal", "-shm"]) {
		const file = join(dataDir, `${DATABASE_FILE_NAME}${suffix}`);
		if (yield* fs.exists(file)) {
			yield* fs.chmod(file, PRIVATE_FILE_MODE);
		}
	}
});

// SQLite ignores the foreign_keys pragma inside a transaction, and drizzle runs the migrations in one. With
// keys on, a migration that rebuilds a table would DROP it and cascade the delete into every child row.
// So keys stay off while migrations run, and pending ones run in a transaction that is undone if they
// leave a row without its parent. Rows that had lost their parent before, while keys were off in an older
// version, are only logged: refusing to start over them would lock the user out for good.
export const runMigrations = Effect.fn("runMigrations")(function* (migrations: Array<MigrationMeta>) {
	const client = yield* SqliteClient.SqliteClient;
	const db = yield* SQLiteBunDrizzle.makeWithDefaults();
	const orphansByTable = Effect.map(client<{ readonly table: string }>`PRAGMA foreign_key_check`, (rows) => {
		const counts = new Map<string, number>();
		for (const { table } of rows) counts.set(table, (counts.get(table) ?? 0) + 1);
		return counts;
	});
	const [journal] =
		yield* client`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`;
	if (!journal) {
		const [existing] =
			yield* client`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1`;
		if (existing) return yield* new IncompatibleDatabase({});
	}
	const applied = journal ? yield* client<{ hash: string }>`SELECT hash FROM __drizzle_migrations ORDER BY id` : [];
	if (applied.some((row, index) => row.hash !== migrations[index]?.hash)) return yield* new IncompatibleDatabase({});
	const pending = applied.length < migrations.length;
	yield* client`PRAGMA foreign_keys = OFF`;
	if (pending) {
		// drizzle's own transaction nests inside this one as a savepoint.
		yield* client.withTransaction(
			Effect.gen(function* () {
				const before = yield* orphansByTable;
				yield* migrate(migrations, db._.session);
				const after = yield* orphansByTable;
				const added = [...after].filter(([table, count]) => count > (before.get(table) ?? 0)).map(([table]) => table);
				if (added.length > 0) return yield* new DatabaseIntegrityError({ tables: added });
				if (before.size > 0) {
					yield* Effect.logWarning("The database holds rows whose parent row is missing, kept as they are").pipe(
						Effect.annotateLogs({ tables: [...before.keys()] }),
					);
				}
			}),
		);
	} else {
		yield* migrate(migrations, db._.session);
	}
	// The client keeps one connection, so this pragma holds for every query.
	yield* client`PRAGMA foreign_keys = ON`;
});

export class LocalDatabase extends Context.Service<
	LocalDatabase,
	{
		// Domain checks return values from `run` and fail outside it, so `run` only fails with driver errors.
		readonly sql: SqliteClient.SqliteClient;
		readonly query: <A>(
			run: (db: LocalDrizzle) => Effect.Effect<A, DriverError>,
		) => Effect.Effect<A, LocalDatabaseError>;
	}
>()("octopus/daemon/database/LocalDatabase") {
	static readonly layer = Layer.effect(
		LocalDatabase,
		Effect.gen(function* () {
			const db = yield* SQLiteBunDrizzle.makeWithDefaults();
			const client = yield* SqliteClient.SqliteClient;
			// Under WAL a commit stays safe from crashes of the app and loses at most the last commits on power loss,
			// without an fsync per write. Some SQLite builds already default to it, so it is set for all of them.
			yield* client`PRAGMA synchronous = NORMAL`;
			yield* runMigrations(embeddedMigrations());
			// The daemon is often killed rather than shut down, so the shutdown optimize below may never run. This
			// form is SQLite's advice for a connection that stays open: it analyzes only what needs it, with a limit.
			yield* client`PRAGMA optimize=0x10002`;
			yield* restrictDatabaseFiles;
			// Runs after every layer that writes has closed and before the connection closes, so the
			// WAL is folded into the database file and truncated.
			// Optimize first, so the statistics it refreshes are part of the checkpointed file.
			yield* Effect.addFinalizer(() =>
				client`PRAGMA optimize`.pipe(
					Effect.andThen(client`PRAGMA wal_checkpoint(TRUNCATE)`),
					Effect.andThen(Effect.logDebug("Optimized and checkpointed the database")),
					Effect.catch((cause) =>
						Effect.logWarning("Could not optimize and checkpoint the database on shutdown", cause),
					),
				),
			);

			return LocalDatabase.of({
				sql: client,
				query: (run) =>
					run(db).pipe(
						Effect.mapError((error) => {
							const cause = withoutValues(error);
							return new LocalDatabaseError({ retryable: cause instanceof SqlError && cause.isRetryable, cause });
						}),
					),
			});
		}),
	).pipe(
		Layer.provide(
			Layer.unwrap(
				Effect.gen(function* () {
					const { dataDir } = yield* DaemonConfig;
					const fs = yield* FileSystem.FileSystem;
					yield* fs.makeDirectory(dataDir, {
						recursive: true,
						mode: PRIVATE_DIRECTORY_MODE,
					});
					// mkdir leaves an existing folder's mode alone, so tighten it explicitly.
					yield* fs.chmod(dataDir, PRIVATE_DIRECTORY_MODE);
					// SqliteClient turns on WAL by default.
					return SqliteClient.layer({
						filename: join(dataDir, DATABASE_FILE_NAME),
						busyTimeout: Duration.seconds(5),
					});
				}),
			),
		),
	);
}
