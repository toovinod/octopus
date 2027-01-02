import { captureSnapshot, matchesSnapshot, uncommittedFiles } from "../checkpoints/workspaceSnapshot.ts";
import { Context, Effect, FileSystem, Layer, RcMap, Schema, Semaphore } from "effect";
import { changesSince, checkpointRef } from "../checkpoints/workspaceCheckpoints.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { inWorktreeLine } from "../workspaces/runWorktreeGit.ts";
import { isWorktreeOf } from "../workspaces/removeWorktree.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { WorkspaceLock } from "../workspaces/WorkspaceLock.ts";
import { continuesLater } from "@repo/contracts/AgentSession";
import { holdsForkCode } from "../workspaces/forkBranch.ts";
import { RequiresGitError } from "@repo/contracts/Project";
import type { ChildProcessSpawner } from "effect/process";
import { TaskErrorCode } from "@repo/contracts/TaskRpcs";
import type { SecureRandom } from "effect/crypto";
import { runGit } from "../git/runGit.ts";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

export class TaskWorktreeError extends Schema.TaggedError<TaskWorktreeError>()("TaskWorktreeError", {
	code: TaskErrorCode,
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

type Checkpoint = { readonly sessionId: string; readonly messageId: string };
// The commits the user saw, and those reviews cover. An empty `reviewed` needs no current review.
type Approval = {
	readonly expected?: { readonly source: string; readonly target: string } | undefined;
	readonly reviewed: readonly string[];
};
const CHECKOUTS_AT_ONCE = 8;
const refused = (code: TaskErrorCode, message: string, cause?: unknown) =>
	new TaskWorktreeError({ code, message, ...(cause === undefined ? {} : { cause }) });

const clean = Effect.fn("clean")(function* (path: string) {
	const status = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"];
	if (yield* runGit(path, ["--no-optional-locks", ...status]))
		return yield* refused("conflict", "Commit or stash all workspace changes before continuing.");
	const fs = yield* FileSystem.FileSystem;
	const markers = [
		"MERGE_HEAD",
		"CHERRY_PICK_HEAD",
		"REVERT_HEAD",
		"rebase-merge",
		"rebase-apply",
		"sequencer",
		"BISECT_START",
	].flatMap((marker) => ["--git-path", marker]);
	for (const marker of (yield* runGit(path, ["rev-parse", ...markers])).split("\n")) {
		if (yield* fs.exists(resolve(path, marker)))
			return yield* refused("conflict", "Finish the active Git operation before continuing.");
	}
});

export class TaskWorktrees extends Context.Service<TaskWorktrees>()("octopus/daemon/orchestration/TaskWorktrees", {
	make: Effect.gen(function* () {
		const workspaces = yield* WorkspaceService;
		const projects = yield* ProjectService;
		const lock = yield* WorkspaceLock;
		const sessions = yield* SessionService;
		const fs = yield* FileSystem.FileSystem;
		const services = yield* Effect.context<
			ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | SecureRandom.SecureRandom
		>();
		const inspect = Effect.fn("inspect")(function* (id: string) {
			const workspace = yield* workspaces.get(id);
			const project = yield* projects.get(workspace.projectId);
			if (project.kind === "folder") return yield* refused("conflict", new RequiresGitError({}).message);
			if (
				workspace.status !== "active" ||
				!project.trusted ||
				!(yield* isWorktreeOf(project.path, yield* fs.realPath(workspace.path))) ||
				(yield* holdsForkCode(workspace))
			)
				return yield* refused("notAllowed", "A trusted, active project workspace is required.");
			const branch = yield* runGit(workspace.path, ["branch", "--show-current"]);
			if (!branch || branch !== workspace.branch)
				return yield* refused("stale", "Workspace branch changed or detached.");
			return {
				...workspace,
				repositoryPath: project.path,
				branch,
				head: yield* runGit(workspace.path, ["rev-parse", "--verify", "HEAD"]),
			};
		});
		// One line per project, so a slow repository holds up only itself, and one per task, so retries share a checkout.
		const checkouts = yield* RcMap.make({ lookup: (_projectId: string) => Semaphore.make(CHECKOUTS_AT_ONCE) });
		const attempts = yield* RcMap.make({ lookup: (_taskId: string) => Semaphore.make(1) });
		const inLine = <A, E, R>(workspaceId: string, taskId: string, effect: Effect.Effect<A, E, R>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const { projectId } = yield* workspaces.get(workspaceId);
					const attempt = yield* RcMap.get(attempts, taskId);
					const checkout = yield* RcMap.get(checkouts, projectId);
					return yield* attempt.withPermit(checkout.withPermit(effect));
				}),
			);
		const ownerRef = (branch: string) => `refs/octopus/tasks/${branch}`;
		const owned = Effect.fn("owned")(function* (workspace: Effect.Success<ReturnType<typeof inspect>>) {
			if (
				workspace.kind !== "worktree" ||
				!/^(task|checkpoint)-[a-f0-9]{48}$/.test(workspace.branch) ||
				!(yield* runGit(workspace.path, ["for-each-ref", "--format=%(refname)", ownerRef(workspace.branch)]).pipe(
					Effect.map((name) => name === ownerRef(workspace.branch)),
				))
			)
				return yield* refused("conflict", "Choose an Octopus task worktree.");
		});
		const snapshot = Effect.fn("TaskWorktrees.snapshot")(
			function* (workspaceId: string, ref: string, include: readonly string[]) {
				return yield* captureSnapshot((yield* inspect(workspaceId)).path, ref, include);
			},
			(effect, id) =>
				lock.starting(id, effect).pipe(
					Effect.catchTag("SnapshotError", (error) => refused(error.code, error.message, error)),
					Effect.provide(services),
				),
		);
		const uncommitted = Effect.fn("TaskWorktrees.uncommitted")(function* (workspaceId: string) {
			return yield* uncommittedFiles((yield* inspect(workspaceId)).path);
		}, Effect.provide(services));
		const prepare = Effect.fn("TaskWorktrees.prepare")(
			function* (
				workspaceId: string,
				taskId: string,
				checkpoint: Checkpoint | null,
				sourceTaskWorkspaceId?: string,
				snapshotCommit?: string,
				// Asked again once the checkout's turn comes, as the task may be cancelled while it waits.
				wanted: Effect.Effect<boolean> = Effect.succeed(true),
			) {
				if (!(yield* wanted)) return yield* refused("stale", "The task was stopped before its checkout was made.");
				const target = yield* inspect(workspaceId);
				const source = sourceTaskWorkspaceId === undefined ? target : yield* inspect(sourceTaskWorkspaceId);
				if (sourceTaskWorkspaceId !== undefined) {
					if (checkpoint || source.projectId !== target.projectId || source.id === target.id)
						return yield* refused("invalidInput", "Choose a separate task in this project without a checkpoint.");
					yield* owned(source);
					if (source.branch.startsWith("checkpoint-"))
						return yield* refused("conflict", "A checkpoint cannot be a task base.");
				}
				const key = createHash("sha256")
					.update(
						JSON.stringify([workspaceId, taskId, checkpoint?.sessionId, checkpoint?.messageId, sourceTaskWorkspaceId]),
					)
					.digest("hex")
					.slice(0, 48);
				const branch = `${checkpoint || snapshotCommit ? "checkpoint" : "task"}-${key}`;
				const marker = ownerRef(branch);
				const ref = `refs/heads/${branch}`;
				const existing = yield* workspaces.findByBranch(target.projectId, branch);
				if (existing) {
					const current = yield* inspect(existing.id);
					yield* owned(current);
					return current.id;
				}
				// Record the pinned start before creating the branch. Startup prunes orphan folders only.
				const readRef = (name: string) =>
					runGit(source.path, ["rev-parse", "--verify", "--quiet", name]).pipe(
						Effect.catchTag("GitCommandError", (error) =>
							error.exitCode === 1 ? Effect.succeed("") : Effect.fail(error),
						),
					);
				const pinned = yield* readRef(marker);
				const tip = yield* readRef(ref);
				if (tip && tip !== pinned)
					return yield* refused(
						"conflict",
						"The task branch is already in use or changed. Inspect it before retrying.",
					);
				let start = pinned || snapshotCommit || source.head;
				if (!pinned && checkpoint) {
					if (![checkpoint.sessionId, checkpoint.messageId].every((part) => /^[a-zA-Z0-9_-]+$/.test(part)))
						return yield* refused("invalidInput", "Invalid checkpoint identifier.");
					const ref = checkpointRef(workspaceId, checkpoint.sessionId, checkpoint.messageId);
					const tree = yield* runGit(source.path, ["show-ref", "--hash", "--verify", ref]);
					start = yield* runGit(source.path, [
						"-c",
						"user.name=Octopus",
						"-c",
						"user.email=octopus@localhost",
						"commit-tree",
						"--no-gpg-sign",
						tree,
						"-p",
						source.head,
						"-m",
						"Start task from Octopus checkpoint",
					]);
				}
				if (!pinned) yield* runGit(source.path, ["update-ref", marker, start, ""]);
				if (!tip) yield* runGit(source.path, ["update-ref", ref, start, ""]);
				const cleanup = Effect.gen(function* () {
					const listed = yield* runGit(source.repositoryPath, ["worktree", "list", "--porcelain", "-z"]);
					if (!listed.split("\0").includes(`branch ${ref}`))
						yield* runGit(source.path, ["update-ref", "-d", ref, start]);
				}).pipe(
					// Nobody can check the branch out between the look and the removal.
					(effect) => inWorktreeLine(source.repositoryPath, effect),
					Effect.catch((error) => Effect.logWarning("Could not clean up task branch", error)),
				);
				const created = yield* workspaces
					.create({ kind: "branch", projectId: source.projectId, branch })
					.pipe(Effect.onError(() => (tip ? Effect.void : cleanup)));
				return created.id;
			},
			(effect, id, task, _checkpoint, review?: string, _snapshot?: string, _wanted?: Effect.Effect<boolean>) =>
				inLine(
					id,
					task,
					review === undefined
						? lock.starting(id, effect)
						: id < review
							? lock.starting(id, lock.starting(review, effect))
							: lock.starting(review, lock.starting(id, effect)),
				).pipe(Effect.provide(services)),
		);
		const pair = Effect.fn("pair")(function* (sourceId: string, targetId: string) {
			const source = yield* inspect(sourceId);
			const target = yield* inspect(targetId);
			if (source.projectId !== target.projectId || source.branch === target.branch)
				return yield* refused("invalidInput", "Choose distinct branches of the same project.");
			const base = yield* runGit(target.path, ["merge-base", source.head, target.head]);
			return { source, target, base };
		});
		const changes = Effect.fn("TaskWorktrees.changes")(function* (sourceId: string, targetId: string) {
			const { source, base } = yield* pair(sourceId, targetId);
			const { files } = yield* changesSince(source.path, base);
			return files.map((file) => file.path);
		}, Effect.provide(services));
		const summary = Effect.fn("TaskWorktrees.summary")(function* (sourceId: string, targetId: string) {
			const source = yield* inspect(sourceId);
			const base = sourceId === targetId ? source.head : (yield* pair(sourceId, targetId)).base;
			const { files } = yield* changesSince(source.path, base);
			return [
				`Branch: ${source.branch.slice(0, 256)}`,
				`HEAD: ${source.head}`,
				`Path: ${JSON.stringify(source.path).slice(0, 1024)}`,
				`Changed files (${files.length}):`,
				...files.slice(0, 40).map((file) => JSON.stringify(file.path).slice(0, 160)),
				...(files.length > 40 ? ["..."] : []),
			].join("\n");
		}, Effect.provide(services));
		const startCommit = Effect.fn("TaskWorktrees.startCommit")(function* (workspaceId: string, prepared: boolean) {
			// `prepare` has just made the same checks. A retry goes straight to its old checkout, so it needs them here.
			const workspace = prepared
				? yield* workspaces.get(workspaceId)
				: yield* inspect(workspaceId).pipe(Effect.tap(owned));
			return yield* runGit(workspace.path, ["rev-parse", "--verify", ownerRef(workspace.branch)]);
		}, Effect.provide(services));
		const revisions = Effect.fn("TaskWorktrees.revisions")(function* (sourceId: string, targetId: string) {
			const [source, target] = yield* Effect.all([inspect(sourceId), inspect(targetId)], { concurrency: 2 });
			const isClean = yield* clean(source.path).pipe(
				Effect.as(true),
				Effect.catchTag("TaskWorktreeError", () => Effect.succeed(false)),
			);
			return { source: source.head, target: target.head, clean: isClean };
		}, Effect.provide(services));
		const unchangedSince = Effect.fn("TaskWorktrees.unchangedSince")(function* (
			workspaceId: string,
			commit: string,
			include: readonly string[],
		) {
			return yield* matchesSnapshot((yield* inspect(workspaceId)).path, commit, include);
		}, Effect.provide(services));
		const idle = Effect.fn("idle")(function* (sourceId: string, targetId: string) {
			for (const id of [sourceId, targetId]) {
				if (
					(yield* sessions.list(id)).some(
						(s) => continuesLater(s.limitPause) || s.status === "running" || s.status === "awaitingApproval",
					)
				)
					return yield* refused("busy", "Wait for active agents before continuing.");
				if (
					(yield* workspaces.listScriptRuns(id)).some((run) => run.status === "pending" || run.status === "processing")
				)
					return yield* refused("busy", "Wait for workspace scripts to finish before continuing.");
			}
		});
		const archive = Effect.fn("TaskWorktrees.archive")(
			function* (sourceId: string, targetId: string) {
				const { source, base } = yield* pair(sourceId, targetId);
				yield* owned(source);
				yield* idle(sourceId, targetId);
				yield* clean(source.path);
				if (base !== source.head) return yield* refused("conflict", "Integrate the task before archiving.");
				if ((yield* inspect(sourceId)).head !== source.head)
					return yield* refused("stale", "Workspace changed during archive.");
				yield* workspaces.archive(sourceId, { force: false });
				return `Archived ${source.branch}. Branch retained for restore.`;
			},
			(effect, a, b) =>
				(a < b ? lock.rewriting(a, lock.rewriting(b, effect)) : lock.rewriting(b, lock.rewriting(a, effect))).pipe(
					Effect.provide(services),
				),
		);
		const readiness = Effect.fn("readiness")(function* (sourceId: string, targetId: string) {
			const { source, target, base } = yield* pair(sourceId, targetId);
			yield* owned(source);
			yield* idle(sourceId, targetId);
			if (source.branch.startsWith("checkpoint-"))
				return yield* refused(
					"notAllowed",
					"Checkpoint branches are for comparison. Cherry-pick only the changes you want.",
				);
			yield* clean(source.path);
			yield* clean(target.path);

			if (base === source.head || base === target.head) return { source, target, base, tree: null };
			const tree = yield* runGit(target.path, [
				"merge-tree",
				"--write-tree",
				"--no-messages",
				target.head,
				source.head,
			]).pipe(
				Effect.catchTag("GitCommandError", (error) =>
					Effect.fail(
						error.exitCode === 1 ? refused("conflict", "Integration conflicts with the target branch.") : error,
					),
				),
			);

			return { source, target, base, tree };
		});
		const resolutionBase = Effect.fn("TaskWorktrees.resolutionBase")(function* (sourceId: string, targetId: string) {
			const { source, target } = yield* pair(sourceId, targetId);
			yield* owned(source);
			if (source.branch.startsWith("checkpoint-"))
				return yield* refused("conflict", "A checkpoint cannot be a task base.");
			yield* idle(sourceId, targetId);
			yield* clean(source.path);
			yield* clean(target.path);
			const conflicts = yield* runGit(target.path, [
				"merge-tree",
				"--write-tree",
				"--name-only",
				"--no-messages",
				target.head,
				source.head,
			]).pipe(
				Effect.map(() => false),
				Effect.catchTag("GitCommandError", (error) =>
					error.exitCode === 1 ? Effect.succeed(true) : Effect.fail(error),
				),
			);
			if (!conflicts) return yield* refused("conflict", "No merge conflict. Check integration readiness again.");
			return target.head;
		}, Effect.provide(services));
		const plan = Effect.fn("TaskWorktrees.plan")(
			function* (sourceId: string, targetId: string) {
				const { source, target, base, tree } = yield* readiness(sourceId, targetId);
				return base === source.head
					? "Already integrated."
					: `Ready to ${tree ? "merge into" : "fast-forward"} ${target.branch}.${tree ? " The combined result has not been reviewed or tested." : ""}`;
			},
			(effect) =>
				effect.pipe(
					Effect.catchTag("TaskWorktreeError", (error) => Effect.succeed(`Blocked: ${error.message}`)),
					Effect.provide(services),
				),
		);
		const integrate = Effect.fn("TaskWorktrees.integrate")(
			function* (sourceId: string, targetId: string, approval: Approval) {
				const { source, target, base, tree } = yield* readiness(sourceId, targetId);
				if (base === source.head) return "Already integrated.";
				const { expected, reviewed } = approval;
				if (expected && (expected.source !== source.head || expected.target !== target.head))
					return yield* refused("stale", "The branch changed since you checked. Check again.");
				if (reviewed.length && !reviewed.includes(source.head))
					return yield* refused(
						"stale",
						`The review covers ${reviewed.at(-1)?.slice(0, 7)}. This branch is now at ${source.head.slice(0, 7)}, so the newest changes have not been reviewed.`,
					);
				let next = source.head;
				if (tree) {
					next = yield* runGit(target.path, [
						"-c",
						"user.name=Octopus",
						"-c",
						"user.email=octopus@localhost",
						"commit-tree",
						"--no-gpg-sign",
						tree,
						"-p",
						target.head,
						"-p",
						source.head,
						"-m",
						`Integrate ${source.branch}`,
					]);
				}
				if ((yield* inspect(targetId)).head !== target.head || (yield* inspect(sourceId)).head !== source.head)
					return yield* refused("stale", "Workspace changed during integration.");
				yield* clean(source.path);
				yield* clean(target.path);
				yield* runGit(target.path, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", next]);
				return `Integrated ${source.branch} into ${target.branch} at ${next}.`;
			},
			(effect, a, b, _approval) =>
				(a < b ? lock.rewriting(a, lock.rewriting(b, effect)) : lock.rewriting(b, lock.rewriting(a, effect))).pipe(
					Effect.provide(services),
				),
		);
		return {
			snapshot,
			uncommitted,
			startCommit,
			revisions,
			unchangedSince,
			prepare,
			changes,
			integrate,
			summary,
			plan,
			archive,
			resolutionBase,
		};
	}),
}) {
	static readonly layer = Layer.effect(TaskWorktrees, TaskWorktrees.make);
}
