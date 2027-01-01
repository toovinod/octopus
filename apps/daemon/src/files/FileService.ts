import { type FileContent, type FileEntry, FileReadError } from "@repo/contracts/WorkspaceFile";
import { Cache, Context, Effect, type FileSystem, Layer } from "effect";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { indexFilePaths, rankFilePaths } from "./rankFilePaths.ts";
import { readWorkspaceFile } from "./readWorkspaceFile.ts";
import type { ChildProcessSpawner } from "effect/process";
import { opendir, realpath } from "node:fs/promises";
import { leavesRoot } from "./leavesRoot.ts";
import { join, normalize } from "node:path";
import { runGit } from "../git/runGit.ts";

// Bigger files are not sent to the viewer, which renders them in full.
export const READ_FILE_BYTE_LIMIT = 1024 * 1024;

// Enough to pick from. The popover shows the best ones, never the whole repo.
export const SEARCH_FILES_LIMIT = 50;

const FOLDER_FILE_LIMIT = 20_000;

const walkFolder = (root: string) =>
	Effect.tryPromise({
		try: async (signal) => {
			const paths: string[] = [];
			const directories: string[] = [];
			const pending = [""];
			const base = await realpath(root);
			while (pending.length) {
				const directory = pending.pop() ?? "";
				const absolute = join(base, directory);
				// A directory can become a symlink after its parent was read.
				if ((await realpath(absolute)) !== absolute) continue;
				for await (const entry of await opendir(absolute)) {
					signal.throwIfAborted();
					if (entry.name === ".git" || entry.name === "node_modules") continue;
					const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
					if (entry.isDirectory()) {
						pending.push(path);
						directories.push(`${path}/`);
					} else if (entry.isFile()) {
						if (paths.length === FOLDER_FILE_LIMIT) return { paths, directories, truncated: true };
						paths.push(path);
					}
				}
			}
			return { paths, directories, truncated: false };
		},
		catch: () => new FileReadError({ path: root }),
	});

// Direct children from workspace-relative paths.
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

		const folders = yield* Cache.make({
			capacity: 8,
			timeToLive: "1 second",
			lookup: (root: string) =>
				walkFolder(root).pipe(
					Effect.map(({ paths, directories, truncated }) => ({
						entries: [...directories, ...paths],
						index: indexFilePaths(paths),
						truncated,
					})),
				),
		});
		const getFileIndexStatus = Effect.fn("FileService.getFileIndexStatus")(function* (workspaceId: string) {
			const { current, projectKind } = yield* workspaces.getWithProjectKind(workspaceId);
			return { truncated: projectKind === "folder" && (yield* Cache.get(folders, current.path)).truncated };
		});

		const listDirectory = Effect.fn("FileService.listDirectory")(function* (workspaceId: string, path: string) {
			const {
				current: { path: root },
				projectKind,
			} = yield* workspaces.getWithProjectKind(workspaceId);
			const directory = path.replace(/^\/+|\/+$/g, "");
			if (leavesRoot(normalize(directory))) {
				return [];
			}
			if (projectKind === "folder") {
				const { entries } = yield* Cache.get(folders, root);
				return childrenOf(
					directory,
					directory === "" ? entries : entries.filter((path) => path.startsWith(`${directory}/`)),
				);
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
			const {
				current: { path: root },
				projectKind,
			} = yield* workspaces.getWithProjectKind(workspaceId);
			const paths = projectKind === "folder" ? (yield* Cache.get(folders, root)).index : yield* Cache.get(index, root);
			return rankFilePaths(paths, query, SEARCH_FILES_LIMIT);
		}, Effect.provide(services));

		return { getFileIndexStatus, listDirectory, readFile, searchFiles };
	}),
}) {
	static readonly layer = Layer.effect(FileService, FileService.make);
}
