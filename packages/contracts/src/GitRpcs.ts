import {
	BranchChangedError,
	CommitFailedError,
	CommitResult,
	DiffFile,
	ForkPullRequestError,
	ForkPushTargetMissingError,
	ForkPushNotAllowedError,
	GhNotAuthenticatedError,
	GhNotInstalledError,
	GitStatus,
	GitTimeoutError,
	NoRemoteError,
	NothingToCommitError,
	PullRequestConversation,
	PullRequestCreateError,
	PullRequestMergeError,
	PullRequestMergeMethod,
	PullRequestNotFoundError,
	PullRequestReadError,
	PullRequestReviewError,
	PullRequestReviewInput,
	PullRequestStatus,
	RemoteBranchDeleteError,
	PushFailedError,
	PushRejectedError,
	WorkspaceDiff,
} from "./Git.ts";
import { Workspace, WorkspaceArchivedError, WorkspaceNotFoundError } from "./Workspace.ts";
import { DaemonInternalError } from "./DaemonInternalError.ts";
import { FileReadError } from "./WorkspaceFile.ts";
import { RequiresGitError } from "./Project.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

const PushError = [
	BranchChangedError,
	NoRemoteError,
	ForkPushTargetMissingError,
	ForkPushNotAllowedError,
	PushRejectedError,
	PushFailedError,
] as const;
const GhError = [GhNotInstalledError, GhNotAuthenticatedError] as const;

export class GitRpcs extends RpcGroup.make(
	Rpc.make("getWorkspaceDiff", {
		payload: { workspaceId: Schema.String },
		success: WorkspaceDiff,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			FileReadError,
			DaemonInternalError,
		]),
	}),
	// One file in full, for a file the workspace diff left out as too large.
	Rpc.make("getFileDiff", {
		payload: {
			workspaceId: Schema.String,
			path: Schema.String,
			oldPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
		},
		success: Schema.NullOr(DiffFile),
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			FileReadError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("getGitStatus", {
		payload: { workspaceId: Schema.String },
		success: GitStatus,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("listIndexChanges", {
		payload: { workspaceId: Schema.String },
		success: Schema.Array(
			Schema.Struct({
				path: Schema.String,
				staged: Schema.Boolean,
				unstaged: Schema.Boolean,
				conflict: Schema.Boolean,
			}),
		),
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("setFileStaged", {
		payload: { workspaceId: Schema.String, path: Schema.NonEmptyString, staged: Schema.Boolean },
		error: Schema.Union([
			CommitFailedError,
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			DaemonInternalError,
		]),
	}),
	// With stagedOnly, commit the existing index without adding working-tree changes.

	Rpc.make("commit", {
		payload: {
			workspaceId: Schema.String,
			message: Schema.NonEmptyString,
			paths: Schema.NullOr(Schema.Array(Schema.String)),
			stagedOnly: Schema.optionalKey(Schema.Boolean),
		},
		success: CommitResult,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			NothingToCommitError,
			CommitFailedError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("push", {
		payload: { workspaceId: Schema.String },
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			...PushError,
			DaemonInternalError,
		]),
	}),
	// Pushes the branch first, then stores the pull request URL on the workspace.
	Rpc.make("createPullRequest", {
		payload: {
			workspaceId: Schema.String,
			title: Schema.NonEmptyString,
			body: Schema.String,
			draft: Schema.Boolean,
		},
		success: Workspace,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			...PushError,
			...GhError,
			PullRequestCreateError,
			ForkPullRequestError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("getPullRequest", {
		payload: { workspaceId: Schema.String },
		success: PullRequestStatus,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			BranchChangedError,
			...GhError,
			PullRequestReadError,
			DaemonInternalError,
		]),
	}),
	// The pull request read again every few seconds while any check is pending. Ends once none is.
	Rpc.make("watchPullRequestChecks", {
		payload: { workspaceId: Schema.String },
		success: PullRequestStatus,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			BranchChangedError,
			...GhError,
			PullRequestReadError,
			DaemonInternalError,
		]),
		stream: true,
	}),
	// Checks one by one, the conversation, reviews and the comments on lines of the diff.
	Rpc.make("getPullRequestConversation", {
		payload: { workspaceId: Schema.String },
		success: PullRequestConversation,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			BranchChangedError,
			...GhError,
			PullRequestNotFoundError,
			PullRequestReadError,
			DaemonInternalError,
		]),
	}),
	Rpc.make("reviewPullRequest", {
		payload: { workspaceId: Schema.String, review: PullRequestReviewInput },
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			BranchChangedError,
			...GhError,
			PullRequestNotFoundError,
			PullRequestReadError,
			PullRequestReviewError,
			DaemonInternalError,
		]),
	}),
	// Returns the pull request as it is after the merge.
	Rpc.make("mergePullRequest", {
		payload: { workspaceId: Schema.String, method: PullRequestMergeMethod, deleteBranch: Schema.Boolean },
		success: PullRequestStatus,
		error: Schema.Union([
			WorkspaceNotFoundError,
			WorkspaceArchivedError,
			RequiresGitError,
			GitTimeoutError,
			BranchChangedError,
			...GhError,
			PullRequestNotFoundError,
			PullRequestMergeError,
			RemoteBranchDeleteError,
			PullRequestReadError,
			DaemonInternalError,
		]),
	}),
) {}
