import { FileContent, FileEntry, FileNotFoundError, FileReadError } from "./WorkspaceFile.ts";
import { DaemonInternalError } from "./DaemonInternalError.ts";
import { WorkspaceNotFoundError } from "./Workspace.ts";
import { GitTimeoutError } from "./Git.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

export class FileRpcs extends RpcGroup.make(
	// The direct children of a folder, skipping what .gitignore ignores. "" is the workspace root.
	Rpc.make("listDirectory", {
		payload: { workspaceId: Schema.String, path: Schema.String },
		success: Schema.Array(FileEntry),
		error: Schema.Union([WorkspaceNotFoundError, FileReadError, GitTimeoutError, DaemonInternalError]),
	}),
	Rpc.make("getFileIndexStatus", {
		payload: { workspaceId: Schema.String },
		success: Schema.Struct({ truncated: Schema.Boolean }),
		error: Schema.Union([WorkspaceNotFoundError, FileReadError, DaemonInternalError]),
	}),
	Rpc.make("readFile", {
		payload: { workspaceId: Schema.String, path: Schema.String },
		success: FileContent,
		error: Schema.Union([WorkspaceNotFoundError, FileNotFoundError, FileReadError, DaemonInternalError]),
	}),
	// The workspace files that best match a query, at most 50, for "@" mentions.
	Rpc.make("searchFiles", {
		payload: { workspaceId: Schema.String, query: Schema.String },
		success: Schema.Array(Schema.String),
		error: Schema.Union([WorkspaceNotFoundError, FileReadError, GitTimeoutError, DaemonInternalError]),
	}),
) {}
