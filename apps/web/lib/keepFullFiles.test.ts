import { keepFullFiles } from "./keepFullFiles.ts";
import { describe, expect, test } from "bun:test";
import { DiffFile } from "@repo/contracts/Git";

const big = (additions: number, content: DiffFile["content"]) =>
	new DiffFile({ path: "big.json", oldPath: null, status: "modified", additions, deletions: 0, content });

const full = big(900, { kind: "text", hunks: [{ header: "@@ -0,0 +1,900 @@", lines: [] }] });
const summary = big(900, { kind: "tooLarge" });
const loaded = new Set(["big.json"]);

describe("keepFullFiles", () => {
	test("keeps showing a file the user loaded in full when a reload summarizes it again, and loads it again", () => {
		expect(keepFullFiles([full], [summary], loaded)).toEqual({ files: [full], stale: [summary] });
	});

	// Equal counts do not mean equal content: a line edited in place adds one line and removes one.
	test("loads a file again even when its counts did not move", () => {
		const edited = big(900, { kind: "tooLarge" });
		expect(keepFullFiles([full], [edited], loaded).stale).toEqual([edited]);
	});

	test("leaves files nobody loaded in full as the reload sent them", () => {
		expect(keepFullFiles([summary], [summary], new Set())).toEqual({ files: [summary], stale: [] });
	});

	test("leaves a file that grew past the limit by itself summarized", () => {
		expect(keepFullFiles([full], [summary], new Set())).toEqual({ files: [summary], stale: [] });
	});
});

test("restarts an in-flight expansion when a newer summary replaces it", () => {
	expect(keepFullFiles([summary], [summary], loaded)).toEqual({ files: [summary], stale: [summary] });
	const renamed = new DiffFile({ ...summary, status: "renamed", oldPath: "previous" });
	expect(keepFullFiles([full], [renamed], loaded)).toEqual({ files: [renamed], stale: [renamed] });
});
