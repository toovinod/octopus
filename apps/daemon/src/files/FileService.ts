import { type FileContent, type FileEntry, FileReadError } from "@repo/contracts/WorkspaceFile";
import { Cache, Context, Effect, type FileSystem, Layer } from "effect";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { indexFilePaths, rankFilePaths } from "./rankFilePaths.ts";
import { readWorkspaceFile } from "./readWorkspaceFile.ts";
import type { ChildProcessSpawner } from "effect/process";
import { readdir, realpath } from "node:fs/promises";
import { leavesRoot } from "./leavesRoot.ts";
import { join, normalize } from "node:path";
import { runGit } from "../git/runGit.ts";

// Bigger files are not sent to the viewer, which renders them in full.
export const READ_FILE_BYTE_LIMIT = 1024 * 1024;

// Enough to pick from. The popover shows the best ones, never the whole repo.
export const SEARCH_FILES_LIMIT = 50;

const FOLDER_FILE_LIMIT = 20_000;

const isCode = (error: unknown, codes: readonly string[]) =>
	error instanceof Error && "code" in error && codes.includes(String(error.code));

// A folder's visible files and folders. A folder that is gone or is a link has none.
const readFolder = (root: string, directory: string) =>
	Effect.tryPromise({
		try: async () => {
			const absolute = join(await realpath(root), directory);
			if ((await realpath(absolute)) !== absolute) return [];
			return (await readdir(absolute, { withFileTypes: true })).filter(
				(entry) => entry.name !== ".git" && entry.name !== "node_modules" && (entry.isDirectory() || entry.isFile()),
			);
		},
		catch: (error) => error,
	}).pipe(
		Effect.catch((error) =>
			directory !== "" && isCode(error, ["ENOENT", "ENOTDIR"])
				? Effect.succeed([])
				: Effect.fail(new FileReadError({ path: directory || root })),
		),
	);

// Nearest folders first, so a cut index keeps the files closest to the root.
const walkFolder = Effect.fn("walkFolder")(function* (root: string) {
	const paths: string[] = [];
	const directories = [""];
	for (const directory of directories) {
		const entries = yield* readFolder(root, directory).pipe(
			// One private folder must not hide the rest.
			Effect.catch((error) => (directory === "" ? Effect.fail(error) : Effect.succeed([]))),
		);
		for (const entry of entries) {
			const path = join(directory, entry.name);
			if ((entry.isDirectory() ? directories : paths).length === FOLDER_FILE_LIMIT) return { paths, truncated: true };
			if (entry.isDirectory()) directories.push(path);
			else paths.push(path);
		}
	}
	return { paths, truncated: false };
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
				walkFolder(root).pipe(Effect.map(({ paths, truncated }) => ({ index: indexFilePaths(paths), truncated }))),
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
			const trimmed = normalize(path.replace(/^\/+|\/+$/g, ""));
			const directory = trimmed === "." ? "" : trimmed;
			if (leavesRoot(directory)) {
				return [];
			}
			if (projectKind === "folder") {
				// Read directly rather than from the index, which can be cut.
				return childrenOf(
					directory,
					(yield* readFolder(root, directory)).map(
						(entry) => join(directory, entry.name) + (entry.isDirectory() ? "/" : ""),
					),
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
