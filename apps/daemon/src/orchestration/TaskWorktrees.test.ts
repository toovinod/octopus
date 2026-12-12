import { checkpointRef, saveCheckpoint } from "../checkpoints/workspaceCheckpoints.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { WorkspaceLock } from "../workspaces/WorkspaceLock.ts";
import { runServiceTest } from "../testing/runServiceTest.ts";
import { Effect, FileSystem, Layer } from "effect";
import { TaskWorktrees } from "./TaskWorktrees.ts";
import { SecureRandom } from "effect/crypto";
import { runGit } from "../git/runGit.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";

const layer = TaskWorktrees.layer.pipe(Layer.provide([WorkspaceLock.layer, SecureRandom.layerWebCrypto]));
const fixture = Effect.fn("fixture")(function* (dir: string) {
	const projects = yield* ProjectService;
	const workspaces = yield* WorkspaceService;
	const tasks = yield* TaskWorktrees;
	const project = yield* projects.add(yield* makeTestRepository(join(dir, "repo")));
	const target = yield* workspaces.create({ kind: "worktree", projectId: project.id, name: "feature" });
	expect(yield* Effect.isFailure(tasks.prepare(target.id, "test", null))).toBe(true);
	yield* projects.setTrust(project.id, true);
	const fs = yield* FileSystem.FileSystem;
	const write = (path: string, text: string) => fs.writeFileString(join(path, "README.md"), text);
	return { target, tasks, workspaces, write, fs };
});

test("branches from committed HEAD or the selected checkpoint without changing dirty files", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, write } = yield* fixture(dir);
			yield* write(target.path, "committed");
			yield* runGit(target.path, ["commit", "-am", "feature"]);
			yield* write(target.path, "checkpoint");
			yield* saveCheckpoint(target.path, checkpointRef(target.id, "s", "m"));
			yield* write(target.path, "later");
			const first = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
			yield* runGit(target.path, ["commit", "-am", "after checkpoint"]);
			const second = yield* workspaces.get(yield* tasks.prepare(target.id, "a", { sessionId: "s", messageId: "m" }));
			expect(yield* runGit(first.path, ["show", "HEAD:README.md"])).toBe("committed");
			expect(yield* runGit(second.path, ["show", "HEAD:README.md"])).toBe("checkpoint");
			expect(yield* runGit(target.path, ["status", "--porcelain"])).toBe("");

			expect(yield* Effect.isFailure(tasks.integrate(second.id, target.id))).toBe(true);
			expect(yield* runGit(target.path, ["show", "HEAD:README.md"])).toBe("later");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("reports overlapping dirty paths and preserves conflicting branches", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, write, fs } = yield* fixture(dir);
			const a = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
			const b = yield* workspaces.get(yield* tasks.prepare(target.id, "b", null));
			for (const child of [a, b]) {
				yield* write(child.path, child.id);
				expect(yield* tasks.changes(child.id, target.id)).toEqual(["README.md"]);
				expect(yield* Effect.isFailure(tasks.integrate(child.id, target.id))).toBe(true);
				yield* runGit(child.path, ["commit", "-am", "task"]);
			}
			yield* tasks.integrate(a.id, target.id);
			expect(yield* Effect.isFailure(tasks.integrate(b.id, target.id))).toBe(true);
			expect(yield* fs.readFileString(join(target.path, "README.md"))).toBe(a.id);
			expect(yield* runGit(target.path, ["status", "--porcelain"])).toBe("");
			expect(yield* fs.readFileString(join(b.path, "README.md"))).toBe(b.id);
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("integrates independent commits once and keeps both histories", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, write, fs } = yield* fixture(dir);
			const child = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
			yield* fs.writeFileString(join(child.path, "new file"), "task");
			expect(yield* tasks.changes(child.id, target.id)).toEqual(["new file"]);
			yield* runGit(child.path, ["add", "."]);
			yield* runGit(child.path, ["commit", "-m", "task"]);
			yield* write(target.path, "independent");
			yield* runGit(target.path, ["commit", "-am", "target"]);
			yield* tasks.integrate(child.id, target.id);
			expect(yield* runGit(target.path, ["show", "HEAD:new file"])).toBe("task");
			expect(yield* runGit(target.path, ["show", "HEAD:README.md"])).toBe("independent");
			expect(yield* tasks.integrate(child.id, target.id)).toBe("Already integrated.");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));
