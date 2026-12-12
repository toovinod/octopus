import type { FileContent, FileEntry } from "@repo/contracts/WorkspaceFile";
import { Cache, Context, Effect, type FileSystem, Layer } from "effect";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { indexFilePaths, rankFilePaths } from "./rankFilePaths.ts";
import { readWorkspaceFile } from "./readWorkspaceFile.ts";
import type { ChildProcessSpawner } from "effect/process";
import { leavesRoot } from "./leavesRoot.ts";
import { runGit } from "../git/runGit.ts";
import { normalize } from "node:path";

// Bigger files are not sent to the viewer, which renders them in full.
export const READ_FILE_BYTE_LIMIT = 1024 * 1024;

// Enough to pick from. The popover shows the best ones, never the whole repo.
export const SEARCH_FILES_LIMIT = 50;

// Children of `directory` from git's list of files, which already leaves out ignored ones.
const childrenOf = (directory: string, files: ReadonlyArray<string>): ReadonlyArray<FileEntry> => {
	const prefix = directory === "" ? "" : `${directory}/`;
	const entries = new Map<string, FileEntry>();
	for (const file of files) {
		const slash = file.indexOf("/", prefix.length);
		const name = file.slice(prefix.length, slash === -1 ? undefined : slash);
		if (name === "" || entries.has(name)) {
			continue;
		}
		entries.set(name, { name, path: `${prefix}${name}`, kind: slash !== -1 ? "directory" : "file" });
	}
	return [...entries.values()].sort((a, b) =>
		a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1,
	);
};

export class FileService extends Context.Service<FileService>()("octopus/daemon/files/FileService", {
	make: Effect.gen(function* () {
		const workspaces = yield* WorkspaceService;
		const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>();

		const listDirectory = Effect.fn("FileService.listDirectory")(function* (workspaceId: string, path: string) {
			const { path: root } = yield* workspaces.get(workspaceId);
			const directory = path.replace(/^\/+|\/+$/g, "");
			if (leavesRoot(normalize(directory))) {
				return [];
			}
			const scope = directory === "" ? [] : ["--", `:(literal)${directory}/`];
			const output = yield* runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", ...scope]);
			return childrenOf(
				directory,
				output.split("\0").filter((file) => file !== ""),
			);
		}, Effect.provide(services));

		const readFile = Effect.fn("FileService.readFile")(function* (workspaceId: string, path: string) {
			const { path: root } = yield* workspaces.get(workspaceId);
			const read = yield* readWorkspaceFile(root, path, READ_FILE_BYTE_LIMIT);
			return { ...read, path } satisfies FileContent;
		}, Effect.provide(services));

		// Share one git listing across concurrent requests and a burst of keystrokes.
		const index = yield* Cache.make({
			capacity: 8,
			timeToLive: "1 second",
			lookup: (root: string) =>
				runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).pipe(
					Effect.provide(services),
					Effect.map((output) => indexFilePaths(output.split("\0").filter((path) => path !== ""))),
				),
		});
		const searchFiles = Effect.fn("FileService.searchFiles")(function* (workspaceId: string, query: string) {
			const { path: root } = yield* workspaces.get(workspaceId);
			return rankFilePaths(yield* Cache.get(index, root), query, SEARCH_FILES_LIMIT);
		}, Effect.provide(services));

		return { listDirectory, readFile, searchFiles };
	}),
}) {
	static readonly layer = Layer.effect(FileService, FileService.make);
}
