import { runInTempDir, runServiceTest, withServices } from "../testing/runServiceTest.ts";
import { checkpointRef, saveCheckpoint } from "../checkpoints/workspaceCheckpoints.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { WorkspaceLock } from "../workspaces/WorkspaceLock.ts";
import { Effect, Fiber, FileSystem, Layer } from "effect";
import { TaskWorktrees } from "./TaskWorktrees.ts";
import { SecureRandom } from "effect/crypto";
import { dirname, join } from "node:path";
import { runGit } from "../git/runGit.ts";
import { expect, test } from "bun:test";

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

test(
	"branches from committed HEAD or the selected checkpoint without changing dirty files",
	() =>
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

				expect(yield* Effect.isFailure(tasks.integrate(second.id, target.id, { reviewed: [] }))).toBe(true);
				expect(yield* runGit(target.path, ["show", "HEAD:README.md"])).toBe("later");
			}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
		),
	20_000,
);

test(
	"reports overlapping dirty paths and preserves conflicting branches",
	() =>
		runServiceTest((dir) =>
			Effect.gen(function* () {
				const { tasks, target, workspaces, write, fs } = yield* fixture(dir);
				const a = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
				const b = yield* workspaces.get(yield* tasks.prepare(target.id, "b", null));
				for (const child of [a, b]) {
					yield* write(child.path, child.id);
					expect(yield* tasks.changes(child.id, target.id)).toEqual(["README.md"]);
					expect(yield* Effect.isFailure(tasks.integrate(child.id, target.id, { reviewed: [] }))).toBe(true);
					yield* runGit(child.path, ["commit", "-am", "task"]);
				}
				yield* tasks.integrate(a.id, target.id, { reviewed: [] });
				expect(yield* tasks.plan(b.id, target.id)).toContain("conflicts");
				expect(yield* tasks.resolutionBase(b.id, target.id)).toBe(yield* runGit(target.path, ["rev-parse", "HEAD"]));
				expect(yield* Effect.isFailure(tasks.integrate(b.id, target.id, { reviewed: [] }))).toBe(true);
				expect(yield* fs.readFileString(join(target.path, "README.md"))).toBe(a.id);
				expect(yield* runGit(target.path, ["status", "--porcelain"])).toBe("");
				expect(yield* fs.readFileString(join(b.path, "README.md"))).toBe(b.id);
			}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
		),
	20_000,
);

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
			expect(yield* tasks.plan(child.id, target.id)).toContain("Ready");
			yield* tasks.integrate(child.id, target.id, { reviewed: [] });
			expect(yield* runGit(target.path, ["show", "HEAD:new file"])).toBe("task");
			expect(yield* runGit(target.path, ["show", "HEAD:README.md"])).toBe("independent");
			expect(yield* tasks.integrate(child.id, target.id, { reviewed: [] })).toBe("Already integrated.");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("integration is bound to the commits that were checked and reviewed", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, write, fs } = yield* fixture(dir);
			const child = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
			expect(yield* tasks.startCommit(child.id, false)).toBe(yield* runGit(target.path, ["rev-parse", "HEAD"]));
			const commit = Effect.fnUntraced(function* (text: string) {
				yield* write(child.path, text);
				yield* runGit(child.path, ["commit", "-am", text]);
				return yield* tasks.revisions(child.id, target.id);
			});
			const first = yield* commit("one");
			const second = yield* commit("two");
			const before = yield* runGit(target.path, ["rev-parse", "HEAD"]);
			const index = yield* runGit(target.path, ["write-tree"]);
			const moved = yield* Effect.flip(tasks.integrate(child.id, target.id, { expected: first, reviewed: [] }));
			expect(moved.message).toContain("The branch changed since you checked.");
			const stale = yield* Effect.flip(tasks.integrate(child.id, target.id, { reviewed: [first.source] }));
			expect(stale.message).toContain(first.source.slice(0, 7));
			expect(stale.message).toContain(second.source.slice(0, 7));
			yield* write(target.path, "target moved");
			yield* runGit(target.path, ["commit", "-am", "target"]);
			expect(yield* Effect.isFailure(tasks.integrate(child.id, target.id, { expected: second, reviewed: [] }))).toBe(
				true,
			);
			yield* runGit(target.path, ["reset", "--hard", before]);
			expect(yield* runGit(target.path, ["write-tree"])).toBe(index);
			expect(yield* fs.readFileString(join(target.path, "README.md"))).not.toBe("two");
			yield* tasks.integrate(child.id, target.id, { expected: second, reviewed: [first.source, second.source] });
			expect(yield* fs.readFileString(join(target.path, "README.md"))).toBe("two");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("retries reuse the task and reviewers see only committed changes", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, write } = yield* fixture(dir);
			const child = yield* workspaces.get(yield* tasks.prepare(target.id, "author", null));
			yield* write(child.path, "committed");
			yield* runGit(child.path, ["commit", "-am", "author"]);
			yield* write(child.path, "draft");
			expect(yield* tasks.prepare(target.id, "author", null)).toBe(child.id);
			const reviewer = yield* workspaces.get(yield* tasks.prepare(target.id, "review", null, child.id));
			expect(yield* runGit(reviewer.path, ["show", "HEAD:README.md"])).toBe("committed");
			expect(yield* tasks.summary(child.id, target.id)).toContain("README.md");
			expect(yield* tasks.plan(child.id, target.id)).toContain("Commit or stash");
			expect(yield* Effect.isFailure(tasks.archive(child.id, target.id))).toBe(true);
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("concurrent retries share one workspace and clean archive retains its branch", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, fs } = yield* fixture(dir);
			const [a, b] = yield* Effect.all(
				[tasks.prepare(target.id, "same", null), tasks.prepare(target.id, "same", null)],
				{ concurrency: "unbounded" },
			);
			expect(a).toBe(b);
			const child = yield* workspaces.get(a);
			expect(yield* Effect.isFailure(tasks.archive(target.id, a))).toBe(true);
			yield* tasks.archive(a, target.id);
			expect((yield* workspaces.get(a)).status).toBe("archived");
			expect(yield* fs.exists(child.path)).toBe(false);
			expect(yield* runGit(target.path, ["rev-parse", child.branch])).toBe(
				yield* runGit(target.path, ["rev-parse", "HEAD"]),
			);
			expect(yield* Effect.isFailure(tasks.prepare(target.id, "same", null))).toBe(true);
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("failed checkout cleans its branch and restart recovers the pinned commit", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, fs, write } = yield* fixture(dir);
			const key = new Bun.CryptoHasher("sha256")
				.update(JSON.stringify([target.id, "retry", null, null, null]))
				.digest("hex")
				.slice(0, 48);
			const branch = `task-${key}`;
			const blocked = join(dirname(target.path), branch);
			yield* fs.writeFileString(blocked, "occupied");
			const head = yield* runGit(target.path, ["rev-parse", "HEAD"]);
			expect(yield* Effect.isFailure(tasks.prepare(target.id, "retry", null))).toBe(true);
			expect(yield* fs.readFileString(blocked)).toBe("occupied");
			expect(yield* runGit(target.path, ["branch", "--list", branch])).toBe("");
			yield* fs.remove(blocked);
			// Simulate a crash just after branch creation and a target moving before retry.
			yield* runGit(target.path, ["branch", branch, head]);
			yield* write(target.path, "advanced");
			yield* runGit(target.path, ["commit", "-am", "advance"]);
			const child = yield* workspaces.get(yield* tasks.prepare(target.id, "retry", null));
			expect(yield* runGit(child.path, ["rev-parse", "HEAD"])).toBe(head);
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

// Runs git until it reaches the slow file, then kills it the way a crash or a power cut would.
const killGitMidway = Effect.fnUntraced(function* (dir: string, path: string, args: string[]) {
	const fs = yield* FileSystem.FileSystem;
	const reading = join(dir, "reading");
	yield* runGit(path, ["config", "filter.slow.smudge", `sh -c 'echo $PPID > "${reading}"; sleep 3; cat'`]);
	const git = Bun.spawn(["git", ...args], { cwd: path, stdout: "ignore", stderr: "ignore" });
	while (!(yield* fs.exists(reading)) || !(yield* fs.readFileString(reading)).trim()) yield* Effect.sleep("20 millis");
	process.kill(Number(yield* fs.readFileString(reading)), "SIGKILL");
	git.kill("SIGKILL");
	yield* Effect.promise(() => git.exited);
	yield* runGit(path, ["config", "--unset", "filter.slow.smudge"]);
});
const addSlowFile = Effect.fnUntraced(function* (path: string) {
	const fs = yield* FileSystem.FileSystem;
	yield* fs.writeFileString(join(path, ".gitattributes"), "*.slow filter=slow\n");
	yield* fs.writeFileString(join(path, "b.slow"), "slow\n");
	yield* runGit(path, ["add", "."]);
	yield* runGit(path, ["commit", "-m", "slow"]);
});

test("a checkout cut off while git made it is replaced after a restart", () =>
	runInTempDir((dir) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const data = join(dir, "data");
			const left = yield* withServices(data)(
				Effect.gen(function* () {
					const { target } = yield* fixture(dir);
					yield* addSlowFile(target.path);
					const head = yield* runGit(target.path, ["rev-parse", "HEAD"]);
					const key = new Bun.CryptoHasher("sha256")
						.update(JSON.stringify([target.id, "cut", null, null, null]))
						.digest("hex")
						.slice(0, 48);
					const branch = `task-${key}`;
					yield* runGit(target.path, ["update-ref", `refs/octopus/tasks/${branch}`, head]);
					yield* runGit(target.path, ["branch", branch, head]);
					const path = join(dirname(target.path), branch);
					yield* killGitMidway(dir, target.path, ["worktree", "add", path, branch]);
					expect(yield* fs.exists(path)).toBe(true);
					return { target, head, path };
				}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
			);
			yield* withServices(data)(
				Effect.gen(function* () {
					const child = yield* (yield* WorkspaceService).get(
						yield* (yield* TaskWorktrees).prepare(left.target.id, "cut", null),
					);
					expect(yield* runGit(child.path, ["rev-parse", "HEAD"])).toBe(left.head);
					expect(yield* runGit(child.path, ["status", "--porcelain"])).toBe("");
				}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
			);
		}),
	));

test("a final merge cut off midway keeps the branch where it was and says what to inspect", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, fs } = yield* fixture(dir);
			const child = yield* workspaces.get(yield* tasks.prepare(target.id, "a", null));
			yield* fs.writeFileString(join(child.path, "a.txt"), "work\n");
			yield* addSlowFile(child.path);
			const before = yield* runGit(target.path, ["rev-parse", "HEAD"]);
			yield* killGitMidway(dir, target.path, ["merge", "--ff-only", child.branch]);
			expect(yield* runGit(target.path, ["rev-parse", "HEAD"])).toBe(before);
			const refused = yield* Effect.flip(tasks.integrate(child.id, target.id, { reviewed: [] }));
			expect(refused.message).toContain("Commit or stash");
			expect(yield* runGit(target.path, ["rev-parse", "HEAD"])).toBe(before);
			expect(yield* runGit(child.path, ["status", "--porcelain"])).toBe("");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("many checkouts start together, and a slow repository does not hold up another project", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces, fs } = yield* fixture(dir);
			const projects = yield* ProjectService;
			const other = yield* projects.add(yield* makeTestRepository(join(dir, "other")));
			yield* projects.setTrust(other.id, true);
			const elsewhere = yield* workspaces.create({ kind: "inPlace", projectId: other.id });
			yield* addSlowFile(target.path);
			// Every checkout of this project waits here until the gate opens.
			const gate = join(dir, "gate");
			yield* runGit(target.path, [
				"config",
				"filter.slow.smudge",
				`sh -c 'while [ ! -e "${gate}" ]; do sleep 0.02; done; cat'`,
			]);
			const burst = yield* Effect.all(
				[
					...Array.from({ length: 12 }, (_, i) => tasks.prepare(target.id, `job ${i}`, null)),
					// A workspace the user makes meanwhile.
					workspaces
						.create({ kind: "worktree", projectId: target.projectId, name: "mine" })
						.pipe(Effect.map((row) => row.id)),
				],
				{ concurrency: "unbounded" },
			).pipe(Effect.forkChild);
			yield* tasks.prepare(elsewhere.id, "lone", null).pipe(Effect.timeout("3 seconds"));
			yield* fs.writeFileString(gate, "");
			const ids = yield* Fiber.join(burst);
			expect(new Set(ids).size).toBe(13);
			for (const id of ids) expect(yield* runGit((yield* workspaces.get(id)).path, ["status", "--porcelain"])).toBe("");
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));

test("archiving a task and a workspace at the same moment never waits forever", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const { tasks, target, workspaces } = yield* fixture(dir);
			for (let round = 0; round < 5; round++) {
				const id = yield* tasks.prepare(target.id, `round ${round}`, null);
				yield* Effect.all(
					[Effect.exit(tasks.archive(id, target.id)), Effect.exit(workspaces.archive(id, { force: false }))],
					{ concurrency: "unbounded" },
				).pipe(Effect.timeout("5 seconds"));
				expect((yield* workspaces.get(id)).status).toBe("archived");
			}
		}).pipe(Effect.provide(layer), Effect.provide(SecureRandom.layerWebCrypto)),
	));
