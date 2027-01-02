import {
	BranchChangedError,
	CommitFailedError,
	CommitResult,
	DiffFile,
	type DiffHunk,
	ForkPullRequestError,
	ForkPushTargetMissingError,
	ForkPushNotAllowedError,
	GitStatus,
	NoRemoteError,
	NothingToCommitError,
	PullRequest,
	PullRequestCheck,
	type PullRequestCheckState,
	PullRequestComment,
	PullRequestConversation,
	PullRequestCreateError,
	PullRequestMergeError,
	type PullRequestMergeMethod,
	PullRequestNotFoundError,
	PullRequestReadError,
	PullRequestReview,
	PullRequestReviewError,
	type PullRequestReviewInput,
	PullRequestState,
	type PullRequestStatus,
	RemoteBranchDeleteError,
	PushFailedError,
	PushRejectedError,
	WorkspaceDiff,
} from "@repo/contracts/Git";
import {
	type ChangedPath,
	type LineCounts,
	parseNameStatus,
	parseNumstat,
	parsePatch,
	parseStatus,
	untrackedHunks,
} from "./parseGitOutput.ts";
import { type Workspace, WorkspaceArchivedError } from "@repo/contracts/Workspace";
import { Context, Effect, type FileSystem, Layer, Schema } from "effect";
import { type GhCommandError, requireGhLogin, runGh } from "./runGh.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { resolveBranchRef } from "../workspaces/createWorktree.ts";
import { readWorkspaceFile } from "../files/readWorkspaceFile.ts";
import { holdsForkCode } from "../workspaces/forkBranch.ts";
import { RequiresGitError } from "@repo/contracts/Project";
import type { ChildProcessSpawner } from "effect/process";
import { leavesRoot } from "../files/leavesRoot.ts";
import { runGit, runGitCapped } from "./runGit.ts";
import { normalize } from "node:path";

// The workspace diff sends at most this many changed lines per file and in total.
// Anything past that is listed as too large and loaded one file at a time.
export const DIFF_FILE_LINE_LIMIT = 2000;
export const DIFF_TOTAL_LINE_LIMIT = 20_000;
// The line limits leave a patch's size to how long its lines are, which in a minified or generated file is huge.
export const PATCH_MAX_LENGTH = 32 * 1024 * 1024;
// Loading one file on request still stops here, to keep the webview responsive.
export const SINGLE_FILE_LINE_LIMIT = 50_000;
const UNTRACKED_BYTE_LIMIT = 1024 * 1024;

// Literal pathspecs, so names with *, ? or : are never read as patterns.
const pathspecs = (paths: ReadonlyArray<string>) => ["--", ...paths.map((path) => `:(literal)${path}`)];

// Check runs have a name, status, conclusion and detailsUrl. Legacy commit statuses have a context, state and targetUrl.
const GhCheck = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	context: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(Schema.String),
	conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
	state: Schema.optionalKey(Schema.String),
	detailsUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
	targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type GhCheck = typeof GhCheck.Type;

const GhAuthor = Schema.NullOr(Schema.Struct({ login: Schema.String }));

const GhConversation = Schema.fromJsonString(
	Schema.Struct({
		number: Schema.Int,
		statusCheckRollup: Schema.NullOr(Schema.Array(GhCheck)),
		comments: Schema.Array(
			Schema.Struct({ id: Schema.String, author: GhAuthor, body: Schema.String, createdAt: Schema.String }),
		),
		reviews: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				author: GhAuthor,
				state: Schema.String,
				body: Schema.String,
				submittedAt: Schema.NullOr(Schema.String),
			}),
		),
	}),
);

// One array per page, as `gh api --paginate --slurp` prints them.
const GhReviewCommentPages = Schema.fromJsonString(
	Schema.Array(
		Schema.Array(
			Schema.Struct({
				id: Schema.Int,
				user: GhAuthor,
				body: Schema.String,
				path: Schema.String,
				line: Schema.NullOr(Schema.Int),
				created_at: Schema.String,
			}),
		),
	),
);

const GhHeadRef = Schema.fromJsonString(Schema.Struct({ headRefName: Schema.String }));

const GhPullRequest = Schema.fromJsonString(
	Schema.Struct({
		number: Schema.Int,
		url: Schema.String,
		title: Schema.String,
		state: PullRequestState,
		isDraft: Schema.Boolean,
		reviewDecision: Schema.NullOr(Schema.String),
		statusCheckRollup: Schema.NullOr(Schema.Array(GhCheck)),
	}),
);

const FAILED_CONCLUSIONS = new Set([
	"FAILURE",
	"TIMED_OUT",
	"CANCELLED",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
	"ERROR",
]);

// Check runs report status and conclusion; legacy commit statuses report only state.
const checkState = (check: GhCheck): PullRequestCheckState => {
	const result = check.status === undefined ? check.state : check.status === "COMPLETED" ? check.conclusion : null;
	if (result === null || result === undefined || result === "" || result === "PENDING" || result === "EXPECTED") {
		return "pending";
	}
	return FAILED_CONCLUSIONS.has(result) ? "failing" : "passing";
};

const summarizeChecks = (checks: ReadonlyArray<GhCheck>) => {
	const summary = { passing: 0, failing: 0, pending: 0 };
	for (const check of checks) {
		summary[checkState(check)]++;
	}
	return summary;
};

const authorName = (author: typeof GhAuthor.Type) => author?.login ?? "ghost";

const MERGE_FLAGS = { squash: "--squash", merge: "--merge", rebase: "--rebase" } as const;
const REVIEW_FLAGS = { approve: "--approve", requestChanges: "--request-changes", comment: "--comment" } as const;

export class GitService extends Context.Service<GitService>()("octopus/daemon/git/GitService", {
	make: Effect.gen(function* () {
		const workspaces = yield* WorkspaceService;
		const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>();

		// An archived worktree folder is gone, and an archived in-place workspace should stay untouched.
		const activeWorkspace = Effect.fnUntraced(function* (workspaceId: string) {
			const { current, projectKind } = yield* workspaces.getWithProjectKind(workspaceId);
			if (projectKind === "folder") return yield* new RequiresGitError({});
			if (current.status === "archived") {
				return yield* new WorkspaceArchivedError({ workspaceId });
			}
			return current;
		});

		// A fork's checkout can set core.hooksPath to its own tracked files, and Octopus never runs a fork's code
		// unasked, so commits and pushes in one skip the hooks.
		const hookArgs = (current: Workspace) =>
			holdsForkCode(current).pipe(Effect.map((fork) => (fork ? ["-c", "core.hooksPath=/dev/null"] : [])));

		// The point where the workspace left its base branch. Without one (unrelated histories, a missing
		// base branch) the diff falls back to HEAD and shows only uncommitted changes.
		const findMergeBase = Effect.fnUntraced(function* (current: Workspace) {
			const fallBack = (reason: string, cause?: unknown) =>
				Effect.logWarning(reason, cause).pipe(Effect.annotateLogs({ workspaceId: current.id }), Effect.as("HEAD"));
			// A repository just initialized has no commit, so everything in it is new.
			const hasCommit = yield* runGit(current.path, ["rev-parse", "--verify", "--quiet", "HEAD"]).pipe(
				Effect.as(true),
				Effect.catchTag("GitCommandError", (error) =>
					error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(error),
				),
			);
			if (!hasCommit) return yield* runGit(current.path, ["hash-object", "-t", "tree", "/dev/null"]);
			// A bare name misses a base branch that only origin has, as when the workspace was made from it.
			const base = yield* resolveBranchRef(current.path, current.baseBranch);
			if (base === null) {
				return yield* fallBack("The base branch is gone, diffing against HEAD");
			}
			return yield* runGit(current.path, ["merge-base", "HEAD", base]).pipe(
				Effect.catchTag("GitCommandError", (cause) =>
					fallBack("No merge base with the base branch, diffing against HEAD", cause),
				),
			);
		});

		const untrackedFile = Effect.fn("GitService.untrackedFile")(function* (
			cwd: string,
			path: string,
			lineBudget: number,
			consume: (bytes: number) => void,
		) {
			const base = { path, oldPath: null, status: "untracked", deletions: 0 } as const;
			const read = yield* readWorkspaceFile(cwd, path, UNTRACKED_BYTE_LIMIT).pipe(
				// Deleted since git listed it, or it resolves outside the workspace: leave it out.
				Effect.catchTag("FileNotFoundError", () =>
					Effect.logInfo("Left an untracked file out of the diff").pipe(Effect.annotateLogs({ path }), Effect.as(null)),
				),
			);
			if (read === null) {
				return null;
			}
			if (read.kind === "text") consume(Buffer.byteLength(read.text));
			if (read.kind === "binary") consume(read.size);
			switch (read.kind) {
				case "tooLarge":
					return new DiffFile({ ...base, additions: 0, content: { kind: "tooLarge" } });
				case "binary":
					return new DiffFile({ ...base, additions: 0, content: { kind: "binary" } });
				case "symlink":
				case "text": {
					// Like git, a new symlink shows the path it points to.
					const text = read.kind === "text" ? read.text : read.target;
					// Count without allocating a line object for every line of a summarized file.
					let additions = 0;
					for (let at = 0; at < text.length; ) {
						additions++;
						const end = text.indexOf("\n", at);
						if (end === -1) break;
						at = end + 1;
					}
					return new DiffFile({
						...base,
						additions,
						content: additions > lineBudget ? { kind: "tooLarge" } : { kind: "text", hunks: untrackedHunks(text) },
					});
				}
			}
		});

		const loadDiff = Effect.fn("GitService.loadDiff")(function* (
			current: Workspace,
			options: {
				readonly oldPath?: string | null | undefined;
				readonly onlyPath: string | null;
				readonly fileLimit: number;
				readonly totalLimit: number;
			},
		) {
			const { path: cwd } = current;
			const mergeBase = yield* findMergeBase(current);
			const only = options.onlyPath === null ? [] : pathspecs([options.onlyPath]);
			// A summary supplies both sides. Older clients omit oldPath and need repository-wide rename detection.
			const trackedPaths =
				options.oldPath === undefined || options.onlyPath === null
					? []
					: options.oldPath === null
						? only
						: pathspecs([options.onlyPath, options.oldPath]);
			const [nameStatus, numstat, untrackedOutput] = yield* Effect.all([
				runGit(cwd, ["diff", "--name-status", "-z", "-M", mergeBase, ...trackedPaths]),
				runGit(cwd, ["diff", "--numstat", "-z", "-M", mergeBase, ...trackedPaths]),
				runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...only]),
			]);
			const counts = parseNumstat(numstat);
			let budget = options.totalLimit;
			// Git needs both sides to recognize a rename. Restrict the patch only after detecting renames.
			const tracked = parseNameStatus(nameStatus)
				.filter((change) => options.onlyPath === null || change.path === options.onlyPath)
				.map((changed) => {
					const count = counts.get(changed.path) ?? { additions: 0, deletions: 0, binary: false };
					const lines = count.additions + count.deletions;
					const fits = !count.binary && lines <= options.fileLimit && lines <= budget;
					if (fits) {
						budget -= lines;
					}
					return { changed, count, fits };
				});

			const fitting = tracked.filter((file) => file.fits);
			const patch =
				fitting.length === 0
					? ""
					: yield* runGitCapped(
							cwd,
							[
								"diff",
								"-M",
								"--no-color",
								"--no-ext-diff",
								mergeBase,
								...pathspecs(
									fitting.flatMap(({ changed }) =>
										changed.oldPath === null ? [changed.path] : [changed.path, changed.oldPath],
									),
								),
							],
							PATCH_MAX_LENGTH,
						).pipe(
							// No sections, so every fitting file shows as too large, with its line counts.
							Effect.catchTag("GitOutputTooLargeError", (error) =>
								Effect.logWarning("The patch passed the output cap, so its files show as too large", error).pipe(
									Effect.annotateLogs({ workspaceId: current.id }),
									Effect.as(""),
								),
							),
						);
			const sections = parsePatch(patch);
			const expected = fitting.length + fitting.filter(({ changed }) => changed.typeChanged).length;
			if (patch !== "" && sections.length !== expected) {
				yield* Effect.logWarning("The patch did not match the changed files, so hunks are left out").pipe(
					Effect.annotateLogs({ workspaceId: current.id, sections: sections.length, files: fitting.length }),
				);
			}
			// Sections come in the files' order, and a type change takes two of them.
			const hunksByPath = new Map<string, { readonly hunks: ReadonlyArray<DiffHunk> }>();
			if (sections.length === expected) {
				let next = 0;
				for (const { changed } of fitting) {
					const parts = sections.slice(next, next + (changed.typeChanged ? 2 : 1));
					next += parts.length;
					hunksByPath.set(changed.path, { hunks: parts.flatMap((part) => part.hunks) });
				}
			}

			const toDiffFile = ({ changed, count }: { changed: ChangedPath; count: LineCounts }) => {
				const section = hunksByPath.get(changed.path);
				return new DiffFile({
					path: changed.path,
					oldPath: changed.oldPath,
					status: changed.status,
					additions: count.additions,
					deletions: count.deletions,
					content: count.binary
						? { kind: "binary" }
						: section === undefined
							? { kind: "tooLarge" }
							: { kind: "text", hunks: section.hunks },
				});
			};

			const untrackedPaths = untrackedOutput.split("\0").filter((path) => path !== "");
			const untracked: Array<DiffFile> = [];
			// Bound aggregate reads even when every file is a one-line bundle.
			let remainingBytes = PATCH_MAX_LENGTH;
			for (const path of untrackedPaths) {
				if (remainingBytes <= 0) {
					untracked.push(
						new DiffFile({
							path,
							oldPath: null,
							status: "untracked",
							additions: 0,
							deletions: 0,
							content: { kind: "tooLarge" },
						}),
					);
					continue;
				}
				const file = yield* untrackedFile(cwd, path, Math.max(0, Math.min(options.fileLimit, budget)), (bytes) => {
					remainingBytes -= bytes;
				});
				if (file === null) {
					continue;
				}
				if (file.content.kind === "text") {
					budget -= file.additions;
				}
				untracked.push(file);
			}
			const files = [...tracked.map(toDiffFile), ...untracked]
				// Byte order, the same order git lists files in.
				.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
			return new WorkspaceDiff({ baseBranch: current.baseBranch, mergeBase, files });
		});

		const getWorkspaceDiff = Effect.fn("GitService.getWorkspaceDiff")(function* (workspaceId: string) {
			const current = yield* activeWorkspace(workspaceId);
			return yield* loadDiff(current, {
				onlyPath: null,
				fileLimit: DIFF_FILE_LINE_LIMIT,
				totalLimit: DIFF_TOTAL_LINE_LIMIT,
			});
		}, Effect.provide(services));

		const getFileDiff = Effect.fn("GitService.getFileDiff")(function* (
			workspaceId: string,
			path: string,
			oldPath?: string | null,
		) {
			const current = yield* activeWorkspace(workspaceId);
			// Only paths inside the workspace can be part of its diff.
			if (leavesRoot(normalize(path)) || (oldPath != null && leavesRoot(normalize(oldPath)))) {
				return null;
			}
			const diff = yield* loadDiff(current, {
				onlyPath: path,
				oldPath,
				fileLimit: SINGLE_FILE_LINE_LIMIT,
				totalLimit: SINGLE_FILE_LINE_LIMIT,
			});
			return diff.files.find((file) => file.path === path) ?? null;
		}, Effect.provide(services));

		const getStatus = Effect.fn("GitService.getStatus")(function* (workspaceId: string) {
			const current = yield* activeWorkspace(workspaceId);
			const output = yield* runGit(current.path, ["status", "--porcelain=v2", "--branch", "-z"]);
			return new GitStatus(parseStatus(output));
		}, Effect.provide(services));

		// Disable rename folding so both sides have an exact path and separate index state.
		const indexChanges = Effect.fnUntraced(function* (cwd: string) {
			const output = yield* runGit(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
			return output
				.split("\0")
				.filter(Boolean)
				.map((record) => {
					const code = record.slice(0, 2);
					const conflict = code.includes("U") || code === "AA" || code === "DD";
					return {
						path: record.slice(3),
						conflict,
						staged: !conflict && code[0] !== " " && code !== "??",
						unstaged: !conflict && code[1] !== " ",
					};
				});
		});
		const listIndexChanges = Effect.fn("GitService.listIndexChanges")(function* (workspaceId: string) {
			return yield* indexChanges((yield* activeWorkspace(workspaceId)).path);
		}, Effect.provide(services));
		const setFileStaged = Effect.fn("GitService.setFileStaged")(function* (
			workspaceId: string,
			path: string,
			staged: boolean,
		) {
			const current = yield* activeWorkspace(workspaceId);
			const file = (yield* indexChanges(current.path)).find((f) => f.path === path);
			if (!file || file.conflict || !(staged ? file.unstaged : file.staged))
				return yield* Effect.fail(new CommitFailedError());
			yield* runGit(current.path, [
				...(yield* hookArgs(current)),
				...(staged ? ["add", "-A"] : ["reset", "-q"]),
				...pathspecs([path]),
			]);
		}, Effect.provide(services));
		const commit = Effect.fn("GitService.commit")(function* (
			workspaceId: string,
			message: string,
			paths: ReadonlyArray<string> | null,
			stagedOnly = false,
		) {
			const current = yield* activeWorkspace(workspaceId);
			const { path: cwd } = current;
			// null means every change. An empty list means none, never "all" through a bare `--`.
			if (paths !== null && paths.length === 0) {
				return yield* new NothingToCommitError();
			}
			const selected = paths === null ? [] : pathspecs(paths);
			if (stagedOnly && paths !== null) return yield* new CommitFailedError();
			if (!stagedOnly) yield* runGit(cwd, [...(yield* hookArgs(current)), "add", "--all", ...selected]);
			// diff --quiet exits 1 when something is staged.
			const nothingStaged = yield* runGit(cwd, ["diff", "--cached", "--quiet", ...selected]).pipe(
				Effect.as(true),
				Effect.catchTag("GitCommandError", (error) =>
					error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(error),
				),
			);
			if (nothingStaged) {
				return yield* new NothingToCommitError();
			}
			yield* runGit(cwd, [...(yield* hookArgs(current)), "commit", "--message", message, ...selected]).pipe(
				Effect.catchTag("GitCommandError", (cause) =>
					Effect.logError("git commit failed", cause).pipe(Effect.andThen(Effect.fail(new CommitFailedError()))),
				),
			);
			const sha = yield* runGit(cwd, ["rev-parse", "HEAD"]);
			yield* Effect.logInfo("Committed").pipe(Effect.annotateLogs({ workspaceId, sha }));
			return new CommitResult({ sha });
		}, Effect.provide(services));

		// The stored branch goes stale when someone switches branches in the worktree, from a terminal or an
		// agent. Pushing, merging or deleting by the stored name would then act on a branch the user is not on.
		const requireWorkspaceBranch = Effect.fn("GitService.requireWorkspaceBranch")(function* (current: Workspace) {
			const checkedOut = yield* runGit(current.path, ["branch", "--show-current"]);
			if (checkedOut !== current.branch) {
				// An empty answer means a detached HEAD.
				return yield* new BranchChangedError({
					expected: current.branch,
					actual: checkedOut === "" ? null : checkedOut,
				});
			}
		});

		const pushWorkspace = Effect.fn("GitService.pushWorkspace")(function* (current: Workspace) {
			yield* requireWorkspaceBranch(current);
			const hooks = yield* hookArgs(current);
			let push: ReadonlyArray<string>;
			if (hooks.length > 0) {
				// A fork's branch goes back where `gh pr checkout` said it came from, never to origin under its local name.
				const config = (key: string) =>
					runGit(current.path, ["config", "--default", "", "--get", `branch.${current.branch}.${key}`]);
				const remote = yield* config("remote");
				const merge = yield* config("merge");
				if (remote === "" || merge === "") {
					return yield* new ForkPushTargetMissingError({ branch: current.branch });
				}
				// `gh pr checkout` pulls the pull request's head when the fork keeps maintainers out, and no push lands there.
				if (merge.startsWith("refs/pull/")) {
					return yield* new ForkPushNotAllowedError({ branch: current.branch });
				}
				push = [...hooks, "push", remote, `refs/heads/${current.branch}:${merge}`];
			} else {
				const remotes = yield* runGit(current.path, ["remote"]);
				if (!remotes.split("\n").includes("origin")) {
					return yield* new NoRemoteError();
				}
				push = ["push", "--set-upstream", "origin", current.branch];
			}
			yield* runGit(current.path, push).pipe(
				Effect.catchTag("GitCommandError", (cause) => {
					const rejected = /\[rejected\]|non-fast-forward|fetch first/.test(cause.stderr);
					return Effect.logError("git push failed", cause).pipe(
						Effect.andThen(
							Effect.fail(
								rejected
									? new PushRejectedError({ branch: current.branch })
									: new PushFailedError({ branch: current.branch }),
							),
						),
					);
				}),
			);
			yield* Effect.logInfo("Pushed").pipe(Effect.annotateLogs({ workspaceId: current.id, branch: current.branch }));
		});

		const push = Effect.fn("GitService.push")(function* (workspaceId: string) {
			yield* pushWorkspace(yield* activeWorkspace(workspaceId));
		}, Effect.provide(services));

		// With no argument, run in the workspace folder, gh finds the pull request of the checked-out branch
		// through the remote it pushes to. A branch argument would be read as a pull request number when it is
		// all digits, and would match a fork's branch of the same name. Everything after uses the number.
		const findPullRequest = Effect.fn("GitService.findPullRequest")(function* (current: Workspace) {
			// gh finds the pull request of the checked-out branch, so after a switch it would answer for another one.
			yield* requireWorkspaceBranch(current);
			const output = yield* runGh(current.path, [
				"pr",
				"view",
				"--json",
				"number,url,title,state,isDraft,reviewDecision,statusCheckRollup",
			]).pipe(
				Effect.map((found): string | null => found),
				Effect.catchTag("GhCommandError", (cause) =>
					/no pull requests found/i.test(cause.stderr)
						? Effect.succeed(null)
						: failGh(current.path, "gh pr view failed", new PullRequestReadError({ branch: current.branch }))(cause),
				),
			);
			if (output === null) {
				return null;
			}
			const found = yield* decodeGh(GhPullRequest, output, current.branch);
			return new PullRequest({
				number: found.number,
				url: found.url,
				title: found.title,
				state: found.state,
				isDraft: found.isDraft,
				reviewDecision: found.reviewDecision === "" ? null : found.reviewDecision,
				checks: summarizeChecks(found.statusCheckRollup ?? []),
			});
		});

		const requirePullRequestNumber = (current: Workspace) =>
			findPullRequest(current).pipe(
				Effect.flatMap((found) =>
					found === null
						? Effect.fail(new PullRequestNotFoundError({ branch: current.branch }))
						: Effect.succeed(String(found.number)),
				),
			);

		const getPullRequest = Effect.fn("GitService.getPullRequest")(function* (workspaceId: string) {
			const current = yield* activeWorkspace(workspaceId);
			const found = yield* findPullRequest(current);
			if (found === null) {
				return { status: "none" } satisfies PullRequestStatus;
			}
			if (found.url !== current.pullRequestUrl) {
				yield* workspaces.setPullRequestUrl(workspaceId, found.url);
			}
			return { status: "found", pullRequest: found } satisfies PullRequestStatus;
		}, Effect.provide(services));

		const createPullRequest = Effect.fn("GitService.createPullRequest")(function* (
			workspaceId: string,
			details: { readonly title: string; readonly body: string; readonly draft: boolean },
		) {
			const current = yield* activeWorkspace(workspaceId);
			// A fork's branch already has its pull request, and a new one would be opened from the wrong repository.
			if (yield* holdsForkCode(current)) {
				return yield* new ForkPullRequestError({ branch: current.branch });
			}
			// Checked first, so a missing login does not leave a pushed branch and no pull request.
			yield* requireGhLogin(current.path);
			yield* pushWorkspace(current);
			const output = yield* runGh(current.path, [
				"pr",
				"create",
				"--title",
				details.title,
				"--body",
				details.body,
				"--base",
				current.baseBranch,
				"--head",
				current.branch,
				...(details.draft ? ["--draft"] : []),
			]).pipe(
				Effect.catchTag("GhCommandError", (cause) =>
					Effect.logError("gh pr create failed", cause).pipe(
						Effect.andThen(Effect.fail(new PullRequestCreateError({ branch: current.branch }))),
					),
				),
			);
			const url = output
				.split("\n")
				.filter((line) => line.startsWith("https://"))
				.at(-1);
			if (url === undefined) {
				yield* Effect.logError("gh pr create printed no URL").pipe(Effect.annotateLogs({ workspaceId }));
				return yield* new PullRequestCreateError({ branch: current.branch });
			}
			yield* Effect.logInfo("Opened pull request").pipe(Effect.annotateLogs({ workspaceId, url }));
			return yield* workspaces.setPullRequestUrl(workspaceId, url);
		}, Effect.provide(services));

		// gh output that does not match its documented JSON is a gh change we need to know about.
		const decodeGh = <A>(schema: Schema.Codec<A, string>, output: string, branch: string) =>
			Schema.decodeUnknownEffect(schema)(output).pipe(
				Effect.catchTag("SchemaError", (cause) =>
					Effect.logError("Could not read gh output", cause).pipe(
						Effect.andThen(Effect.fail(new PullRequestReadError({ branch }))),
					),
				),
			);

		// Any gh failure: a missing login first, then the error the caller names.
		const failGh =
			<E>(cwd: string, message: string, error: E) =>
			(cause: GhCommandError) =>
				requireGhLogin(cwd).pipe(Effect.andThen(Effect.logError(message, cause)), Effect.andThen(Effect.fail(error)));

		const getPullRequestConversation = Effect.fn("GitService.getPullRequestConversation")(function* (
			workspaceId: string,
		) {
			const current = yield* activeWorkspace(workspaceId);
			const { branch } = current;
			const number = yield* requirePullRequestNumber(current);
			const viewed = yield* runGh(current.path, [
				"pr",
				"view",
				number,
				"--json",
				"number,statusCheckRollup,comments,reviews",
			]).pipe(
				Effect.catchTag(
					"GhCommandError",
					failGh(current.path, "gh pr view failed", new PullRequestReadError({ branch })),
				),
			);
			const conversation = yield* decodeGh(GhConversation, viewed, branch);
			// gh fills in {owner}/{repo} from the repository's remote. 100 is GitHub's largest page, and --paginate
			// follows the rest. --slurp wraps the pages in one array, so the output is always one JSON document.
			const lineComments = yield* runGh(current.path, [
				"api",
				"--paginate",
				"--slurp",
				`repos/{owner}/{repo}/pulls/${conversation.number}/comments?per_page=100`,
			]).pipe(
				Effect.catchTag("GhCommandError", failGh(current.path, "gh api failed", new PullRequestReadError({ branch }))),
				Effect.flatMap((output) => decodeGh(GhReviewCommentPages, output, branch)),
				Effect.map((pages) => pages.flat()),
			);
			return new PullRequestConversation({
				checks: (conversation.statusCheckRollup ?? []).map(
					(check) =>
						new PullRequestCheck({
							name: check.name ?? check.context ?? "Check",
							state: checkState(check),
							url: check.detailsUrl ?? check.targetUrl ?? null,
						}),
				),
				comments: conversation.comments.map(
					(comment) =>
						new PullRequestComment({
							id: comment.id,
							author: authorName(comment.author),
							body: comment.body,
							createdAt: comment.createdAt,
							path: null,
							line: null,
						}),
				),
				reviewComments: lineComments.map(
					(comment) =>
						new PullRequestComment({
							id: String(comment.id),
							author: authorName(comment.user),
							body: comment.body,
							createdAt: comment.created_at,
							path: comment.path,
							line: comment.line,
						}),
				),
				reviews: conversation.reviews.map(
					(review) =>
						new PullRequestReview({
							id: review.id,
							author: authorName(review.author),
							state: review.state,
							body: review.body,
							submittedAt: review.submittedAt,
						}),
				),
			});
		}, Effect.provide(services));

		const reviewPullRequest = Effect.fn("GitService.reviewPullRequest")(function* (
			workspaceId: string,
			review: PullRequestReviewInput,
		) {
			const current = yield* activeWorkspace(workspaceId);
			const number = yield* requirePullRequestNumber(current);
			yield* runGh(current.path, [
				"pr",
				"review",
				number,
				REVIEW_FLAGS[review.verdict],
				...(review.body === "" ? [] : ["--body", review.body]),
			]).pipe(
				Effect.catchTag(
					"GhCommandError",
					failGh(current.path, "gh pr review failed", new PullRequestReviewError({ branch: current.branch })),
				),
			);
			yield* Effect.logInfo("Reviewed pull request").pipe(
				Effect.annotateLogs({ workspaceId, verdict: review.verdict }),
			);
		}, Effect.provide(services));

		const mergePullRequest = Effect.fn("GitService.mergePullRequest")(function* (
			workspaceId: string,
			method: PullRequestMergeMethod,
			deleteBranch: boolean,
		) {
			const current = yield* activeWorkspace(workspaceId);
			const { branch } = current;
			const number = yield* requirePullRequestNumber(current);
			// A fork's branch lives in the fork, which Octopus does not push deletes to.
			const fork = deleteBranch && (yield* holdsForkCode(current));
			if (fork) {
				yield* Effect.logInfo("Kept the fork's branch, which lives in the fork").pipe(
					Effect.annotateLogs({ workspaceId }),
				);
			}
			// Read before merging, so a gh failure here leaves the pull request open instead of half done.
			const headRefName =
				deleteBranch && !fork
					? yield* runGh(current.path, ["pr", "view", number, "--json", "headRefName"]).pipe(
							Effect.catchTag(
								"GhCommandError",
								failGh(current.path, "gh pr view failed", new PullRequestReadError({ branch })),
							),
							Effect.flatMap((output) => decodeGh(GhHeadRef, output, branch)),
							Effect.map((found) => found.headRefName),
						)
					: null;
			yield* runGh(current.path, ["pr", "merge", number, MERGE_FLAGS[method]]).pipe(
				Effect.catchTag(
					"GhCommandError",
					failGh(current.path, "gh pr merge failed", new PullRequestMergeError({ branch })),
				),
			);
			yield* Effect.logInfo("Merged pull request").pipe(Effect.annotateLogs({ workspaceId, method }));
			// Not gh's --delete-branch: it also switches the local checkout, which a worktree cannot do while the base
			// branch is checked out in the project folder. The local branch goes when the workspace is archived.
			if (headRefName !== null && headRefName !== branch) {
				// gh finds the pull request through the upstream, which can name another branch. Deleting the
				// workspace's branch on origin would then remove a branch this pull request never used.
				yield* Effect.logError("The pull request's head is not the workspace branch, so no branch was deleted").pipe(
					Effect.annotateLogs({ workspaceId, branch, headRefName }),
				);
				return yield* new RemoteBranchDeleteError({ branch: headRefName });
			}
			if (headRefName !== null) {
				yield* runGit(current.path, ["push", "origin", "--delete", branch]).pipe(
					Effect.catchTag("GitCommandError", (cause) =>
						Effect.logError("Could not delete the remote branch", cause).pipe(
							Effect.andThen(Effect.fail(new RemoteBranchDeleteError({ branch }))),
						),
					),
				);
			}
			return yield* getPullRequest(workspaceId);
		}, Effect.provide(services));

		return {
			getWorkspaceDiff,
			getFileDiff,
			getStatus,
			listIndexChanges,
			setFileStaged,
			commit,
			push,
			getPullRequest,
			createPullRequest,
			getPullRequestConversation,
			reviewPullRequest,
			mergePullRequest,
		};
	}),
}) {
	static readonly layer = Layer.effect(GitService, GitService.make);
}
