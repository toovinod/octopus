import { changesSince, checkpointRef } from "../checkpoints/workspaceCheckpoints.ts";
import { Context, Effect, FileSystem, Layer, Schema, Hash } from "effect";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { isWorktreeOf } from "../workspaces/removeWorktree.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { SessionService } from "../sessions/SessionService.ts";
import { WorkspaceLock } from "../workspaces/WorkspaceLock.ts";
import { holdsForkCode } from "../workspaces/forkBranch.ts";
import type { ChildProcessSpawner } from "effect/process";
import type { SecureRandom } from "effect/crypto";
import { newId } from "../database/newId.ts";
import { runGit } from "../git/runGit.ts";
import { resolve } from "node:path";

export class TaskWorktreeError extends Schema.TaggedError<TaskWorktreeError>()("TaskWorktreeError", {
	message: Schema.String,
}) {}

type Checkpoint = { readonly sessionId: string; readonly messageId: string };
const refused = (message: string) => new TaskWorktreeError({ message });

const clean = Effect.fn("clean")(function* (path: string) {
	if (yield* runGit(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]))
		return yield* refused("Commit or stash all workspace changes before integration.");
	const fs = yield* FileSystem.FileSystem;
	for (const marker of [
		"MERGE_HEAD",
		"CHERRY_PICK_HEAD",
		"REVERT_HEAD",
		"rebase-merge",
		"rebase-apply",
		"sequencer",
		"BISECT_START",
	]) {
		if (yield* fs.exists(resolve(path, yield* runGit(path, ["rev-parse", "--git-path", marker]))))
			return yield* refused("Finish the active Git operation before integration.");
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
			if (
				workspace.status !== "active" ||
				!project.trusted ||
				!(yield* isWorktreeOf(project.path, yield* fs.realPath(workspace.path))) ||
				(yield* holdsForkCode(workspace))
			)
				return yield* refused("A trusted, active project workspace is required.");
			const branch = yield* runGit(workspace.path, ["branch", "--show-current"]);
			if (!branch || branch !== workspace.branch) return yield* refused("Workspace branch changed or detached.");
			return { ...workspace, branch, head: yield* runGit(workspace.path, ["rev-parse", "--verify", "HEAD"]) };
		});
		const prepare = Effect.fn("TaskWorktrees.prepare")(
			function* (workspaceId: string, taskId: string, checkpoint: Checkpoint | null) {
				const source = yield* inspect(workspaceId);
				let start = source.head;
				if (checkpoint) {
					if (![checkpoint.sessionId, checkpoint.messageId].every((part) => /^[a-zA-Z0-9_-]+$/.test(part)))
						return yield* refused("Invalid checkpoint identifier.");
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
				// Pin the exact commit before WorkspaceService can launch setup in the new folder.
				const branch = `${checkpoint ? "checkpoint" : "task"}-${(Hash.string(taskId) >>> 0).toString(16)}-${yield* newId}`;
				yield* runGit(source.path, ["branch", "--no-track", branch, start]);
				const created = yield* workspaces
					.create({ kind: "branch", projectId: source.projectId, branch })
					.pipe(
						Effect.onError(() =>
							runGit(source.path, ["update-ref", "-d", `refs/heads/${branch}`, start]).pipe(Effect.ignore),
						),
					);
				return created.id;
			},
			(effect, id) => lock.starting(id, effect).pipe(Effect.provide(services)),
		);
		const pair = Effect.fn("pair")(function* (sourceId: string, targetId: string) {
			const source = yield* inspect(sourceId);
			const target = yield* inspect(targetId);
			if (source.projectId !== target.projectId || source.branch === target.branch)
				return yield* refused("Choose distinct branches of the same project.");
			const base = yield* runGit(target.path, ["merge-base", source.head, target.head]);
			return { source, target, base };
		});
		const changes = Effect.fn("TaskWorktrees.changes")(function* (sourceId: string, targetId: string) {
			const { source, base } = yield* pair(sourceId, targetId);
			const { files } = yield* changesSince(source.path, base);
			return files.map((file) => file.path);
		}, Effect.provide(services));
		const integrate = Effect.fn("TaskWorktrees.integrate")(
			function* (sourceId: string, targetId: string) {
				const { source, target, base } = yield* pair(sourceId, targetId);
				for (const id of [sourceId, targetId]) {
					if ((yield* sessions.list(id)).some((s) => s.status === "running" || s.status === "awaitingApproval"))
						return yield* refused("Wait for active agents before integrating.");
				}
				if (source.branch.startsWith("checkpoint-"))
					return yield* refused("Checkpoint branches are for comparison. Cherry-pick only the changes you want.");
				if (source.kind !== "worktree" || !/^task-[0-9a-f]+-[0-9a-f-]{36}$/.test(source.branch))
					return yield* refused("Integration requires a task worktree.");
				yield* clean(source.path);
				yield* clean(target.path);
				if (base === source.head) return "Already integrated.";
				let next = source.head;
				if (base !== target.head) {
					// Compute the merge off-index. A conflict cannot leave the user's checkout mid-merge.
					const tree = yield* runGit(target.path, [
						"merge-tree",
						"--write-tree",
						"--no-messages",
						target.head,
						source.head,
					]).pipe(
						Effect.catchTag("GitCommandError", (error) =>
							Effect.fail(error.exitCode === 1 ? refused("Integration conflicts with the target branch.") : error),
						),
					);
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
					return yield* refused("Workspace changed during integration.");
				yield* clean(source.path);
				yield* clean(target.path);
				yield* runGit(target.path, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", next]);
				return `Integrated ${source.branch} into ${target.branch} at ${next}.`;
			},
			(effect, a, b) =>
				(a < b ? lock.rewriting(a, lock.rewriting(b, effect)) : lock.rewriting(b, lock.rewriting(a, effect))).pipe(
					Effect.provide(services),
				),
		);
		return { prepare, changes, integrate };
	}),
}) {
	static readonly layer = Layer.effect(TaskWorktrees, TaskWorktrees.make);
}
