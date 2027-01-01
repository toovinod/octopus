import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { runServiceTest } from "../testing/runServiceTest.ts";
import { ProjectFolderName } from "@repo/contracts/Project";
import { ProjectService } from "./ProjectService.ts";
import { Effect, FileSystem, Schema } from "effect";
import { describe, expect, test } from "bun:test";
import { runGit } from "../git/runGit.ts";
import { join } from "node:path";

describe("ProjectService", () => {
	test("folder project request inside a repository opens its root", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const root = yield* makeTestRepository(join(tempDir, "repo"));
				const fs = yield* FileSystem.FileSystem;
				yield* fs.makeDirectory(join(root, "src"));
				expect(yield* (yield* ProjectService).add(join(root, "src"), false, true)).toMatchObject({
					kind: "git",
					path: yield* fs.realPath(root),
				});
			}),
		);
	});

	test("withoutGit never initializes a repository even when both flags are set", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = join(tempDir, "notes");
				yield* fs.makeDirectory(path);
				const projects = yield* ProjectService;
				expect((yield* projects.add(path, true, true)).kind).toBe("folder");
				expect(yield* fs.exists(join(path, ".git"))).toBe(false);
			}),
		);
	});

	test("rejects a folder that is not a git repository", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.flatMap(ProjectService, (projects) => Effect.flip(projects.add(tempDir))),
		);
		expect(error._tag).toBe("NotAGitRepositoryError");
	});

	test("opt-in local history leaves existing files untracked and has no remote", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = join(tempDir, "existing");
				yield* fs.makeDirectory(path);
				yield* fs.writeFileString(join(path, "notes.txt"), "untouched");
				const projects = yield* ProjectService;
				const added = yield* projects.add(path, true);
				return [
					added.defaultBranch,
					yield* runGit(path, ["remote"]),
					yield* runGit(path, ["ls-files"]),
					yield* fs.readFileString(join(path, "notes.txt")),
					yield* runGit(path, ["status", "--short"]),
				];
			}),
		);
		expect(result).toEqual(["main", "", "", "untouched", "?? notes.txt"]);
	});
	test("initializing a folder whose parent became a repository adds no second project", () =>
		runServiceTest((dir) =>
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const fs = yield* FileSystem.FileSystem;
				const parent = yield* makeTestRepository(join(dir, "parent"));
				const hidden = join(parent, ".git");
				yield* fs.rename(hidden, join(dir, "later"));
				yield* fs.makeDirectory(join(parent, "sub"));
				yield* projects.add(join(parent, "sub"), false, true);
				yield* fs.rename(join(dir, "later"), hidden);
				expect(yield* Effect.isFailure(projects.add(join(parent, "sub"), true))).toBe(true);
				expect((yield* projects.list).map((row) => row.kind)).toEqual(["folder"]);
			}),
		));

	test("refuses to initialize over an existing Git marker", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = join(tempDir, "existing");
				yield* fs.makeDirectory(path);
				yield* fs.writeFileString(join(path, ".git"), "invalid");
				const projects = yield* ProjectService;
				yield* Effect.flip(projects.add(path, true));
				return yield* fs.readFileString(join(path, ".git"));
			}),
		);
		expect(result).toBe("invalid");
	});
	test("rejects a folder that does not exist", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.flatMap(ProjectService, (projects) => Effect.flip(projects.add(join(tempDir, "missing")))),
		);
		expect(error._tag).toBe("ProjectFolderNotFoundError");
	});

	test("adds a repository once and lists it", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				const added = yield* projects.add(path);
				const again = yield* Effect.flip(projects.add(path));
				return { added, again, listed: yield* projects.list };
			}),
		);
		expect(result.added.name).toBe("repo");
		expect(result.again._tag).toBe("ProjectAlreadyAddedError");
		expect(result.listed).toEqual([result.added]);
	});

	test("reads the default branch from origin/HEAD first", async () => {
		const project = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const origin = yield* makeTestRepository(join(tempDir, "origin"));
				yield* runGit(origin, ["branch", "-m", "trunk"]);
				const clone = join(tempDir, "clone");
				yield* runGit(tempDir, ["clone", "--quiet", origin, clone]);
				yield* runGit(clone, ["checkout", "-b", "feature"]);
				yield* runGit(clone, ["config", "init.defaultBranch", "other"]);
				return yield* Effect.flatMap(ProjectService, (projects) => projects.add(clone));
			}),
		);
		expect(project.defaultBranch).toBe("trunk");
	});

	test("falls back to init.defaultBranch without origin/HEAD", async () => {
		const project = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				yield* runGit(path, ["branch", "develop"]);
				yield* runGit(path, ["checkout", "-b", "feature"]);
				yield* runGit(path, ["config", "init.defaultBranch", "develop"]);
				return yield* Effect.flatMap(ProjectService, (projects) => projects.add(path));
			}),
		);
		expect(project.defaultBranch).toBe("develop");
	});

	test("skips an init.defaultBranch that is not a branch in the repository", async () => {
		const project = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				yield* runGit(path, ["checkout", "-b", "feature"]);
				yield* runGit(path, ["config", "init.defaultBranch", "develop"]);
				return yield* Effect.flatMap(ProjectService, (projects) => projects.add(path));
			}),
		);
		expect(project.defaultBranch).toBe("feature");
	});

	test("falls back to the checked-out branch last", async () => {
		const project = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const path = yield* makeTestRepository(join(tempDir, "repo"));
				yield* runGit(path, ["checkout", "-b", "feature"]);
				// An empty local value hides any global init.defaultBranch.
				yield* runGit(path, ["config", "init.defaultBranch", ""]);
				return yield* Effect.flatMap(ProjectService, (projects) => projects.add(path));
			}),
		);
		expect(project.defaultBranch).toBe("feature");
	});

	test("updates scripts and treats blank ones as none", async () => {
		const project = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const added = yield* projects.add(yield* makeTestRepository(join(tempDir, "repo")));
				return yield* projects.updateScripts(added.id, {
					setupScript: " bun install ",
					runScript: "  ",
				});
			}),
		);
		expect(project.setupScript).toBe("bun install");
		expect(project.runScript).toBeNull();
	});

	test("starts untrusted and saves the trust setting", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const added = yield* projects.add(yield* makeTestRepository(join(tempDir, "repo")));
				const trusted = yield* projects.setTrust(added.id, true);
				const missing = yield* Effect.flip(projects.setTrust("missing", true));
				return { added, trusted, reloaded: yield* projects.get(added.id), missing };
			}),
		);
		expect(result.added.trusted).toBe(false);
		expect(result.trusted.trusted).toBe(true);
		expect(result.reloaded.trusted).toBe(true);
		expect(result.missing._tag).toBe("ProjectNotFoundError");
	});

	test("creates a new folder with a repository and an empty first commit, then adds it", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const projects = yield* ProjectService;
				const created = yield* projects.create(tempDir, "fresh");
				const again = yield* Effect.flip(projects.create(tempDir, "fresh"));
				const missingParent = yield* Effect.flip(projects.create(join(tempDir, "nope"), "x"));
				return {
					tempDir,
					created,
					again,
					missingParent,
					log: yield* runGit(created.path, ["log", "--format=%s"]),
				};
			}),
		);
		expect(result.created).toMatchObject({ name: "fresh", defaultBranch: "main" });
		expect(result.created.path).toEndWith("/fresh");
		expect(result.log).toBe("Initial commit");
		expect(result.again._tag).toBe("ProjectFolderExistsError");
		expect(result.missingParent._tag).toBe("ProjectFolderNotFoundError");
	});

	test("creates the first commit with no git identity and with gpg signing that would fail", async () => {
		// Git as on a fresh machine: no identity it may guess, and signing turned on with a gpg that fails.
		const isolated = {
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_COUNT: "3",
			GIT_CONFIG_KEY_0: "user.useConfigOnly",
			GIT_CONFIG_VALUE_0: "true",
			GIT_CONFIG_KEY_1: "commit.gpgsign",
			GIT_CONFIG_VALUE_1: "true",
			GIT_CONFIG_KEY_2: "gpg.program",
			GIT_CONFIG_VALUE_2: "false",
		};
		const previous = Object.fromEntries(Object.keys(isolated).map((key) => [key, process.env[key]]));
		Object.assign(process.env, isolated);
		const log = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* Effect.flatMap(ProjectService, (projects) => projects.create(tempDir, "fresh"));
				return yield* runGit(created.path, ["log", "--format=%s by %an"]);
			}),
		).finally(() => {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});
		expect(log).toBe("Initial commit by Octopus");
	});

	test("rejects folder names that would leave the parent folder", () => {
		const isValid = Schema.is(ProjectFolderName);
		expect(["app", "my app", "a.b"].map(isValid)).toEqual([true, true, true]);
		expect(["..", ".", "a/b", "", "../x"].map(isValid)).toEqual([false, false, false, false, false]);
	});
});
