import { type LogFile, makeLogFile, MAX_WAITING_LINES } from "./makeLogFile.ts";
import { runInTempDir } from "../testing/runServiceTest.ts";
import { Clock, Effect, FileSystem, Schema } from "effect";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const NAME = "daemon.log";
const decodeLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			n: Schema.optional(Schema.Number),
			type: Schema.optional(Schema.String),
			lines: Schema.optional(Schema.Number),
		}),
	),
);

// Opens the file, lets the test write to it and closes it, which flushes what is waiting.
const withLogFile = (directory: string, maxBytes: number, run: (file: LogFile) => Effect.Effect<void>) =>
	makeLogFile(directory, NAME, maxBytes).pipe(Effect.flatMap(run), Effect.scoped);

const writeNumbers = (file: LogFile, from: number, count: number) =>
	Effect.sync(() => {
		for (let n = from; n < from + count; n++) file.write({ n });
	});

// Oldest first, as the file being written has no time in its name.
const readFiles = Effect.fnUntraced(function* (directory: string) {
	const fs = yield* FileSystem.FileSystem;
	const names = (yield* fs.readDirectory(directory)).sort();
	return yield* Effect.forEach([...names.slice(1), ...names.slice(0, 1)], (name) =>
		Effect.gen(function* () {
			const text = yield* fs.readFileString(join(directory, name));
			const { mode } = yield* fs.stat(join(directory, name));
			return {
				size: text.length,
				mode: mode & 0o777,
				lines: text
					.split("\n")
					.filter(Boolean)
					.map((line) => decodeLine(line)),
			};
		}),
	);
});

describe("makeLogFile", () => {
	test("keeps five private files within the size limit and drops the oldest lines", async () => {
		const files = await runInTempDir((directory) =>
			withLogFile(directory, 100, (file) => writeNumbers(file, 100, 100)).pipe(Effect.andThen(readFiles(directory))),
		);
		expect(files).toHaveLength(5);
		expect(files.every(({ size, mode }) => size <= 100 && mode === 0o600)).toBe(true);
		const numbers = files.flatMap(({ lines }) => lines.map(({ n }) => n ?? 0));
		expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, index) => 200 - numbers.length + index));
	});

	test("goes on in the same files after a restart", async () => {
		const files = await runInTempDir((directory) =>
			withLogFile(directory, 100, (file) => writeNumbers(file, 10, 15)).pipe(
				Effect.andThen(withLogFile(directory, 100, (file) => writeNumbers(file, 25, 15))),
				Effect.andThen(readFiles(directory)),
			),
		);
		expect(files.flatMap(({ lines }) => lines.map(({ n }) => n))).toEqual(
			Array.from({ length: 30 }, (_, index) => index + 10),
		);
	});

	test("drops the oldest lines even when the clock went back", async () => {
		const files = await runInTempDir((directory) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const later = (yield* Clock.currentTimeMillis) + 3_600_000;
				for (const n of [1, 2, 3, 4]) {
					yield* fs.writeFileString(join(directory, `${NAME}.${later + n}.0000000${n}`), `{"n":${n}}\n`);
				}
				yield* withLogFile(directory, 100, (file) => writeNumbers(file, 10, 15));
				return yield* readFiles(directory);
			}),
		);
		expect(files.flatMap(({ lines }) => lines.map(({ n }) => n))).toEqual([
			2,
			3,
			4,
			...Array.from({ length: 15 }, (_, index) => index + 10),
		]);
	});

	test("keeps every line whole when two writers share the files", async () => {
		const files = await runInTempDir((directory) =>
			Effect.forEach(
				[100, 200],
				(from) =>
					withLogFile(directory, 1_000, (file) =>
						Effect.forEach([0, 50], (offset) =>
							writeNumbers(file, from + offset, 50).pipe(Effect.andThen(Effect.sleep("150 millis"))),
						),
					),
				{ concurrency: 2 },
			).pipe(Effect.andThen(readFiles(directory))),
		);
		expect(files.flatMap(({ lines }) => lines.map(({ n }) => n ?? 0)).sort()).toEqual(
			Array.from({ length: 200 }, (_, index) => index + 100),
		);
	});

	test("drops lines while the folder cannot be written, and counts them once it can", async () => {
		const files = await runInTempDir((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = join(tempDir, "logs");
				yield* fs.writeFileString(directory, "a file where the folder should be");
				yield* withLogFile(directory, 1_000, (file) =>
					Effect.gen(function* () {
						yield* writeNumbers(file, 0, 3);
						yield* Effect.sleep("250 millis");
						yield* fs.remove(directory).pipe(Effect.orDie);
						yield* writeNumbers(file, 3, 1);
					}),
				);
				return yield* readFiles(directory);
			}),
		);
		expect(files.flatMap(({ lines }) => lines)).toMatchObject([{ n: 3 }, { type: "dropped", lines: 3 }]);
	});

	test("drops and counts the newest lines when the buffer is full", async () => {
		const files = await runInTempDir((directory) =>
			withLogFile(directory, 1_000_000, (file) => writeNumbers(file, 0, MAX_WAITING_LINES + 7)).pipe(
				Effect.andThen(readFiles(directory)),
			),
		);
		const lines = files.flatMap((file) => file.lines);
		expect(lines.slice(-2)).toMatchObject([{ n: MAX_WAITING_LINES - 1 }, { type: "dropped", lines: 7 }]);
		expect(lines).toHaveLength(MAX_WAITING_LINES + 1);
	});
});
