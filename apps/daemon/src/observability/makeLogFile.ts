import { type Cause, Clock, DateTime, Deferred, Effect, Fiber, FileSystem, Queue } from "effect";
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../database/LocalDatabase.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

// Counts the file being written.
const MAX_FILES = 5;
export const MAX_WAITING_LINES = 10_000;
const WRITE_SPACING = "100 millis";
const FLUSH_TIMEOUT = "1 second";

export interface LogFile {
	// Never waits and never fails. A line that finds the buffer full is dropped and counted in the file.
	readonly write: (line: Readonly<Record<string, unknown>>) => void;
}

const encode = (line: Readonly<Record<string, unknown>>) => `${JSON.stringify(line)}\n`;

// JSON lines in a file that is renamed to `<name>.<time>.<writer>` when it is full. A rename never replaces another
// file and each write opens the file again, so two daemons that share a directory for a moment lose no lines.
export const makeLogFile = Effect.fnUntraced(function* (directory: string, name: string, maxBytes: number) {
	const fs = yield* FileSystem.FileSystem;
	const path = join(directory, name);
	const waiting = yield* Queue.dropping<string, Cause.Done>(MAX_WAITING_LINES);
	const closing = yield* Deferred.make<void>();
	let dropped = 0;
	// Set after a write that failed, which can leave half a line at the end of the file.
	let failed = false;
	const writerId = randomBytes(4).toString("hex");

	const rotated = fs
		.readDirectory(directory)
		.pipe(Effect.map((files) => files.filter((file) => file.startsWith(`${name}.`)).sort()));
	const rotate = Effect.gen(function* () {
		// After every file already there, also when the clock went back, so the order of names is the order of lines.
		const newest =
			Number(
				(yield* rotated)
					.at(-1)
					?.slice(name.length + 1)
					.split(".")[0],
			) || 0;
		const rotatedAt = Math.max(yield* Clock.currentTimeMillis, newest + 1);
		yield* fs.rename(path, `${path}.${rotatedAt}.${writerId}`).pipe(
			// The other daemon already renamed it.
			Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
		);
		const old = yield* rotated;
		yield* Effect.forEach(old.slice(0, -(MAX_FILES - 1)), (file) => fs.remove(join(directory, file), { force: true }), {
			discard: true,
		});
	});

	const append = Effect.fnUntraced(function* (lines: ReadonlyArray<string>) {
		yield* fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
		let size = yield* fs.stat(path).pipe(
			Effect.map((file) => Number(file.size)),
			// A new file, or the other daemon just renamed it.
			Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(0)),
		);
		let text = failed && size > 0 ? "\n" : "";
		const save = Effect.suspend(() => fs.writeFileString(path, text, { flag: "a", mode: PRIVATE_FILE_MODE }));
		for (const line of lines) {
			const bytes = Buffer.byteLength(line);
			if (size > 0 && size + bytes > maxBytes) {
				if (text !== "") yield* save;
				yield* rotate;
				size = 0;
				text = "";
			}
			size += bytes;
			text += line;
		}
		yield* save;
	});

	const flush = Effect.fnUntraced(
		function* (lines: ReadonlyArray<string>) {
			const lost = dropped;
			const time = DateTime.formatIso(yield* DateTime.now);
			yield* append(lost === 0 ? lines : [...lines, encode({ time, type: "dropped", lines: lost })]);
			dropped -= lost;
			failed = false;
		},
		(effect, lines) =>
			Effect.catch(effect, (cause) => {
				dropped += lines.length;
				if (failed) return Effect.void;
				failed = true;
				return Effect.logWarning("Could not write a log file, so its lines are dropped", cause);
			}),
	);

	const writer = yield* Queue.takeAll(waiting).pipe(
		Effect.flatMap(flush),
		Effect.andThen(Deferred.await(closing).pipe(Effect.timeoutOption(WRITE_SPACING))),
		Effect.forever,
		// Queue.end signals normal shutdown. flush already reports write errors.
		Effect.ignore,
		Effect.forkScoped,
	);
	// Runs before the writer is interrupted, so the last lines still reach the file.
	yield* Effect.addFinalizer(() =>
		Queue.end(waiting).pipe(
			Effect.andThen(Deferred.succeed(closing, undefined)),
			Effect.andThen(Fiber.await(writer)),
			Effect.timeoutOption(FLUSH_TIMEOUT),
		),
	);

	return {
		write: (line) => {
			if (!Queue.offerUnsafe(waiting, encode(line))) dropped++;
		},
	} satisfies LogFile;
});
