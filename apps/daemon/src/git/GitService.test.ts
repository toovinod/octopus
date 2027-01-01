import { DIFF_FILE_LINE_LIMIT, DIFF_TOTAL_LINE_LIMIT, GitService, PATCH_MAX_LENGTH } from "./GitService.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { WorkspaceService } from "../workspaces/WorkspaceService.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { runServiceTest } from "../testing/runServiceTest.ts";
import { describe, expect, test } from "bun:test";
import { fakeGh } from "../testing/fakeGh.ts";
import { Effect, FileSystem } from "effect";
import { GhSettings } from "./runGh.ts";
import { runGit } from "./runGit.ts";
import { join } from "node:path";

// Reuses the repository at tempDir/repo when a test prepared one.
const createWorkspace = Effect.fn("createWorkspace")(function* (tempDir: string) {
	const fs = yield* FileSystem.FileSystem;
	const projects = yield* ProjectService;
	const workspaces = yield* WorkspaceService;
	const repositoryPath = join(tempDir, "repo");
	if (!(yield* fs.exists(repositoryPath))) {
		yield* makeTestRepository(repositoryPath);
	}
	const project = yield* projects.add(repositoryPath);
	return yield* workspaces.create({ kind: "worktree", projectId: project.id, name: "feature" });
});

// A bare repository that the project pushes to as origin.
const addOrigin = Effect.fn("addOrigin")(function* (tempDir: string, repositoryPath: string) {
	const originPath = join(tempDir, "origin.git");
	yield* runGit(tempDir, ["init", "--bare", "--initial-branch=main", originPath]);
	yield* runGit(repositoryPath, ["remote", "add", "origin", originPath]);
	return originPath;
});

// What `gh pr view --json ...` prints in a workspace whose branch has pull request 7.
const foundJson = JSON.stringify({
	number: 7,
	url: "https://github.com/acme/repo/pull/7",
	title: "Add feature",
	state: "OPEN",
	isDraft: false,
	reviewDecision: "",
	statusCheckRollup: [],
});

describe("GitService diff", () => {
	test("a folder that just became a repository shows its files as new", () =>
		runServiceTest((dir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const projects = yield* ProjectService;
				const path = join(dir, "notes");
				yield* fs.makeDirectory(path);
				yield* fs.writeFileString(join(path, "a.txt"), "a\n");
				const project = yield* projects.add(path, false, true);
				const workspace = yield* (yield* WorkspaceService).create({ kind: "inPlace", projectId: project.id });
				yield* projects.add(path, true);
				const git = yield* GitService;
				yield* fs.writeFileString(join(path, "b.txt"), "b\n");
				yield* runGit(path, ["add", "b.txt"]);
				const { files } = yield* git.getWorkspaceDiff(workspace.id);
				expect(files.map((file) => [file.path, file.status]).sort()).toEqual([
					["a.txt", "untracked"],
					["b.txt", "added"],
				]);
			}),
		));

	test("folder project rejects Git actions before running Git or gh", async () => {
		await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const projects = yield* ProjectService;
				const workspaces = yield* WorkspaceService;
				const path = join(tempDir, "notes");
				yield* fs.makeDirectory(path);
				const project = yield* projects.add(path, false, true);
				const { id } = yield* workspaces.create({ kind: "inPlace", projectId: project.id });
				const git = yield* GitService;
				const failures = yield* Effect.all([
					Effect.flip(workspaces.create({ kind: "worktree", projectId: project.id, name: "test" })),
					Effect.flip(workspaces.listProjectBranches(project.id)),
					Effect.flip(workspaces.listProjectPullRequests(project.id)),
					Effect.flip(workspaces.listProjectIssues(project.id)),
					Effect.flip(git.getWorkspaceDiff(id)),
					Effect.flip(git.getFileDiff(id, "notes.txt")),
					Effect.flip(git.getStatus(id)),
					Effect.flip(git.listIndexChanges(id)),
					Effect.flip(git.setFileStaged(id, "notes.txt", true)),
					Effect.flip(git.commit(id, "test", null)),
					Effect.flip(git.push(id)),
					Effect.flip(git.getPullRequest(id)),
					Effect.flip(git.createPullRequest(id, { title: "test", body: "", draft: true })),
					Effect.flip(git.getPullRequestConversation(id)),
					Effect.flip(git.reviewPullRequest(id, { verdict: "approve", body: "" })),
					Effect.flip(git.mergePullRequest(id, "squash", false)),
				]);
				for (const failure of failures) expect(failure._tag).toBe("RequiresGitError");
				expect(yield* fs.exists(join(path, ".git"))).toBe(false);
			}),
		);
	});

	test("shows committed, modified, deleted, renamed, untracked and binary changes against the base", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				// The base branch holds the files the workspace deletes and renames.
				const repositoryPath = join(tempDir, "repo");
				yield* makeTestRepository(repositoryPath);
				yield* fs.writeFileString(join(repositoryPath, "gone.txt"), "bye\n");
				yield* fs.writeFileString(join(repositoryPath, "old-name.txt"), "same content\nacross a rename\nfor git\n");
				yield* runGit(repositoryPath, ["add", "."]);
				yield* runGit(repositoryPath, ["commit", "-m", "base"]);
				const created = yield* createWorkspace(tempDir);
				const write = (path: string, text: string) => fs.writeFileString(join(created.path, path), text);
				yield* write("README.md", "hello\nworld\n");
				yield* fs.remove(join(created.path, "gone.txt"));
				yield* runGit(created.path, ["mv", "old-name.txt", "new-name.txt"]);
				yield* write("untracked.txt", "fresh\n");
				yield* fs.writeFile(join(created.path, "image.bin"), new Uint8Array([0, 1, 2, 0]));
				yield* write(".gitignore", "ignored.log\n");
				yield* write("ignored.log", "noise\n");
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		const byPath = new Map(diff.files.map((file) => [file.path, file]));
		expect(diff.baseBranch).toBe("main");
		expect([...byPath.keys()]).toEqual([
			".gitignore",
			"README.md",
			"gone.txt",
			"image.bin",
			"new-name.txt",
			"untracked.txt",
		]);
		expect(byPath.get("README.md")).toMatchObject({ status: "modified", additions: 1, deletions: 0 });
		expect(byPath.get("README.md")?.content).toEqual({
			kind: "text",
			hunks: [
				{
					header: "@@ -1 +1,2 @@",
					lines: [
						{ kind: "context", oldLine: 1, newLine: 1, text: "hello" },
						{ kind: "add", oldLine: null, newLine: 2, text: "world" },
					],
				},
			],
		});
		expect(byPath.get("gone.txt")).toMatchObject({ status: "deleted", deletions: 1 });
		expect(byPath.get("new-name.txt")).toMatchObject({ status: "renamed", oldPath: "old-name.txt" });
		expect(byPath.get("untracked.txt")).toMatchObject({ status: "untracked", additions: 1 });
		expect(byPath.get("image.bin")?.content).toEqual({ kind: "binary" });
	});

	test("marks the files whose patch passes the output cap as too large, rather than fail the diff", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const created = yield* createWorkspace(tempDir);
				// One line counts as one line against the budget, however long it is, as in a minified bundle.
				yield* fs.writeFileString(join(created.path, "README.md"), `${"x".repeat(PATCH_MAX_LENGTH)}\n`);
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		expect(diff.files).toMatchObject([{ path: "README.md", additions: 1, content: { kind: "tooLarge" } }]);
	});

	test("shows only the changed line of a file that was renamed and edited", async () => {
		const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const repositoryPath = join(tempDir, "repo");
				yield* makeTestRepository(repositoryPath);
				yield* fs.writeFileString(join(repositoryPath, "notes"), `${lines.join("\n")}\n`);
				yield* runGit(repositoryPath, ["add", "."]);
				yield* runGit(repositoryPath, ["commit", "-m", "base"]);
				const created = yield* createWorkspace(tempDir);
				yield* runGit(created.path, ["mv", "notes", "journal"]);
				const edited = lines.map((line, index) => (index === 9 ? "line ten" : line));
				yield* fs.writeFileString(join(created.path, "journal"), `${edited.join("\n")}\n`);
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		const file = diff.files.find((changed) => changed.path === "journal");
		expect(file).toMatchObject({ status: "renamed", oldPath: "notes", additions: 1, deletions: 1 });
		const changedLines =
			file?.content.kind === "text"
				? file.content.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== "context")
				: [];
		expect(changedLines.map((line) => [line.kind, line.text])).toEqual([
			["delete", "line 10"],
			["add", "line ten"],
		]);
	});

	test("keeps every file's hunks when one file became a symlink", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const repositoryPath = join(tempDir, "repo");
				yield* makeTestRepository(repositoryPath);
				for (const name of ["a.txt", "b.txt", "c.txt"]) {
					yield* fs.writeFileString(join(repositoryPath, name), `${name}\n`);
				}
				yield* runGit(repositoryPath, ["add", "."]);
				yield* runGit(repositoryPath, ["commit", "-m", "base"]);
				const created = yield* createWorkspace(tempDir);
				yield* fs.writeFileString(join(created.path, "a.txt"), "a edited\n");
				yield* fs.remove(join(created.path, "b.txt"));
				yield* fs.symlink("a.txt", join(created.path, "b.txt"));
				yield* fs.writeFileString(join(created.path, "c.txt"), "c edited\n");
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		expect(diff.files.map((file) => [file.path, file.content.kind])).toEqual([
			["a.txt", "text"],
			["b.txt", "text"],
			["c.txt", "text"],
		]);
		const symlink = diff.files.find((file) => file.path === "b.txt");
		const lines = symlink?.content.kind === "text" ? symlink.content.hunks.flatMap((hunk) => hunk.lines) : [];
		expect(lines.map((line) => [line.kind, line.text])).toEqual([
			["delete", "b.txt"],
			["add", "a.txt"],
		]);
	});

	test("includes commits made in the workspace since it left the base branch", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const created = yield* createWorkspace(tempDir);
				yield* fs.writeFileString(join(created.path, "feature.txt"), "a\n");
				yield* runGit(created.path, ["add", "."]);
				yield* runGit(created.path, ["commit", "-m", "feature"]);
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		expect(diff.files.map((file) => [file.path, file.status])).toEqual([["feature.txt", "added"]]);
	});

	test("reports the HEAD fallback when the base branch disappears", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				yield* runGit(join(tempDir, "repo"), ["branch", "-m", "main", "renamed-base"]);
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		expect(diff).toMatchObject({ baseBranch: "main", mergeBase: "HEAD", files: [] });
	});
	test("diffs against a base branch that only origin has", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const projects = yield* ProjectService;
				const workspaces = yield* WorkspaceService;
				const repositoryPath = yield* makeTestRepository(join(tempDir, "repo"));
				yield* addOrigin(tempDir, repositoryPath);
				yield* runGit(repositoryPath, ["checkout", "-b", "develop"]);
				yield* runGit(repositoryPath, ["commit", "--allow-empty", "-m", "develop work"]);
				yield* runGit(repositoryPath, ["push", "origin", "develop"]);
				yield* runGit(repositoryPath, ["checkout", "main"]);
				yield* runGit(repositoryPath, ["branch", "-D", "develop"]);
				const project = yield* projects.add(repositoryPath);
				const created = yield* workspaces.create({
					kind: "worktree",
					projectId: project.id,
					name: "feature",
					baseBranch: "develop",
				});
				yield* fs.writeFileString(join(created.path, "feature.txt"), "feature\n");
				yield* runGit(created.path, ["add", "feature.txt"]);
				yield* runGit(created.path, ["commit", "-m", "feature"]);
				return {
					diff: yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id)),
					base: yield* runGit(repositoryPath, ["rev-parse", "origin/develop"]),
				};
			}),
		);
		expect(diff.diff.mergeBase).toBe(diff.base);
		expect(diff.diff.files.map((file) => file.path)).toEqual(["feature.txt"]);
	});

	test("bounds untracked reads and still expands a deferred path", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const data = new Uint8Array(1024 * 1024);
				for (let i = 0; i < PATCH_MAX_LENGTH / data.length; i++)
					yield* fs.writeFile(join(created.path, `blob-${i}`), data);
				yield* fs.writeFileString(join(created.path, "z.txt"), "visible\n");
				return {
					last: (yield* git.getWorkspaceDiff(created.id)).files.at(-1),
					full: yield* git.getFileDiff(created.id, "z.txt"),
				};
			}),
		);
		expect(result.last).toMatchObject({ path: "z.txt", content: { kind: "tooLarge" } });
		expect(result.full).toMatchObject({ additions: 1, content: { kind: "text" } });
	});

	test("once the line budget is spent, still labels untracked files and counts their lines", async () => {
		const diff = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const created = yield* createWorkspace(tempDir);
				const lines = `${Array.from({ length: DIFF_FILE_LINE_LIMIT }, (_, line) => `line ${line}`).join("\n")}\n`;
				const fitting = DIFF_TOTAL_LINE_LIMIT / DIFF_FILE_LINE_LIMIT;
				for (let index = 0; index < fitting; index++) {
					yield* fs.writeFileString(join(created.path, `file-${String(index).padStart(2, "0")}.txt`), lines);
				}
				yield* fs.writeFileString(join(created.path, "zz-over.txt"), "one\ntwo\n");
				yield* fs.writeFile(join(created.path, "zz-picture.bin"), new Uint8Array([0, 1, 2, 0]));
				return yield* Effect.flatMap(GitService, (git) => git.getWorkspaceDiff(created.id));
			}),
		);
		expect(diff.files.slice(0, -2).every((file) => file.content.kind === "text")).toBe(true);
		expect(diff.files.slice(-2)).toMatchObject([
			{ path: "zz-over.txt", status: "untracked", additions: 2, content: { kind: "tooLarge" } },
			{ path: "zz-picture.bin", status: "untracked", additions: 0, content: { kind: "binary" } },
		]);
	});

	test("leaves a huge file out of the summary and loads it on request", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const lines = Array.from({ length: DIFF_FILE_LINE_LIMIT + 1 }, (_, line) => `line ${line}`).join("\n");
				yield* fs.writeFileString(join(created.path, "big.txt"), `${lines}\n`);
				yield* runGit(created.path, ["add", "."]);
				yield* fs.writeFileString(join(created.path, "small.txt"), "small\n");
				return {
					diff: yield* git.getWorkspaceDiff(created.id),
					single: yield* git.getFileDiff(created.id, "big.txt"),
				};
			}),
		);
		const [big, small] = result.diff.files;
		expect(big).toMatchObject({ path: "big.txt", additions: DIFF_FILE_LINE_LIMIT + 1, content: { kind: "tooLarge" } });
		expect(small?.content.kind).toBe("text");
		expect(result.single?.content.kind).toBe("text");
	});
});

describe("GitService commit and push", () => {
	test("commits only the selected files, then everything", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				yield* fs.writeFileString(join(created.path, "a.txt"), "a\n");
				yield* fs.writeFileString(join(created.path, "b.txt"), "b\n");
				const none = yield* Effect.flip(git.commit(created.id, "no files", []));
				yield* git.commit(created.id, "add a", ["a.txt"]);
				const afterFirst = yield* runGit(created.path, ["status", "--porcelain"]);
				const second = yield* git.commit(created.id, "add the rest", null);
				const nothing = yield* Effect.flip(git.commit(created.id, "again", null));
				return {
					none,
					afterFirst,
					second,
					nothing,
					head: yield* runGit(created.path, ["rev-parse", "HEAD"]),
					log: yield* runGit(created.path, ["log", "--format=%s", "-2"]),
					status: yield* git.getStatus(created.id),
				};
			}),
		);
		expect(result.none._tag).toBe("NothingToCommitError");
		expect(result.afterFirst).toBe("?? b.txt");
		expect(result.second.sha).toBe(result.head);
		expect(result.log).toBe("add the rest\nadd a");
		expect(result.nothing._tag).toBe("NothingToCommitError");
		expect(result.status).toMatchObject({ branch: "feature", upstream: null, changedFiles: 0 });
	});

	test("pushes with an upstream, then reports how far ahead the branch is", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				yield* git.push(created.id);
				yield* runGit(created.path, ["commit", "--allow-empty", "-m", "more"]);
				return {
					status: yield* git.getStatus(created.id),
					remoteBranch: yield* runGit(origin, ["branch", "--list", "feature"]),
				};
			}),
		);
		expect(result.remoteBranch).toContain("feature");
		expect(result.status).toMatchObject({ upstream: "origin/feature", ahead: 1, behind: 0 });
	});

	test("explains a missing remote and a rejected push", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const noRemote = yield* Effect.flip(git.push(created.id));
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				// Someone else pushed a different feature branch first.
				const other = yield* makeTestRepository(join(tempDir, "other"));
				yield* runGit(other, ["commit", "--allow-empty", "-m", "theirs"]);
				yield* runGit(other, ["push", origin, "main:feature"]);
				return { noRemote, rejected: yield* Effect.flip(git.push(created.id)) };
			}),
		);
		expect(result.noRemote._tag).toBe("NoRemoteError");
		expect(result.rejected._tag).toBe("PushRejectedError");
	});
});

describe("GitService pull requests", () => {
	test("reports a missing gh", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				return yield* Effect.flatMap(GitService, (git) => Effect.flip(git.getPullRequest(created.id)));
			}).pipe(Effect.provideService(GhSettings, { executable: "/nonexistent/gh" })),
		);
		expect(error._tag).toBe("GhNotInstalledError");
	});

	test("refuses to push or open a pull request when gh is signed out", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				const executable = yield* fakeGh(tempDir, "exit 1");
				const error = yield* Effect.flatMap(GitService, (git) =>
					Effect.flip(git.createPullRequest(created.id, { title: "t", body: "", draft: false })),
				).pipe(Effect.provideService(GhSettings, { executable }));
				return { error, remoteBranches: yield* runGit(origin, ["branch", "--list"]) };
			}),
		);
		expect(result.error._tag).toBe("GhNotAuthenticatedError");
		expect(result.remoteBranches).toBe("");
	});

	test("pushes, opens the pull request, stores its URL and reads its status", async () => {
		const prJson = JSON.stringify({
			number: 7,
			url: "https://github.com/acme/repo/pull/7",
			title: "Add feature",
			state: "OPEN",
			isDraft: true,
			reviewDecision: "",
			statusCheckRollup: [
				{ status: "COMPLETED", conclusion: "SUCCESS" },
				{ status: "IN_PROGRESS", conclusion: "" },
				{ status: "COMPLETED", conclusion: "FAILURE" },
				{ state: "SUCCESS" },
			],
		});
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				const executable = yield* fakeGh(
					tempDir,
					[
						'case "$1 $2" in',
						'  "auth status") exit 0 ;;',
						'  "pr create") echo "Creating pull request"; echo "https://github.com/acme/repo/pull/7" ;;',
						`  "pr view") [ -f "${tempDir}/created" ] || { echo "no pull requests found for branch" >&2; exit 1; }; echo '${prJson}' ;;`,
						"esac",
						`[ "$2" = create ] && touch "${tempDir}/created"`,
						"exit 0",
					].join("\n"),
				);
				return yield* Effect.gen(function* () {
					const before = yield* git.getPullRequest(created.id);
					const updated = yield* git.createPullRequest(created.id, { title: "Add feature", body: "Body", draft: true });
					return {
						before,
						updated,
						after: yield* git.getPullRequest(created.id),
						remoteBranch: yield* runGit(origin, ["branch", "--list", "feature"]),
						ghLog: yield* fs.readFileString(join(tempDir, "gh.log")),
					};
				}).pipe(Effect.provideService(GhSettings, { executable }));
			}),
		);
		expect(result.before).toEqual({ status: "none" });
		expect(result.updated.pullRequestUrl).toBe("https://github.com/acme/repo/pull/7");
		expect(result.remoteBranch).toContain("feature");
		expect(result.ghLog).toContain("pr create --title Add feature --body Body --base main --head feature --draft");
		// No branch argument: gh would read a branch named only with digits as a pull request number.
		expect(result.ghLog).toContain("pr view --json number,url");
		expect(result.after).toMatchObject({
			status: "found",
			pullRequest: { number: 7, isDraft: true, reviewDecision: null, checks: { passing: 2, failing: 1, pending: 1 } },
		});
	});

	test("reads checks one by one, the conversation, reviews and line comments", async () => {
		const viewJson = JSON.stringify({
			number: 7,
			statusCheckRollup: [
				{ name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/build" },
				{ context: "deploy", state: "PENDING", targetUrl: null },
			],
			comments: [{ id: "IC_1", author: { login: "ana" }, body: "Nice", createdAt: "2026-01-01T00:00:00Z" }],
			reviews: [
				{ id: "PRR_1", author: null, state: "CHANGES_REQUESTED", body: "Fix it", submittedAt: "2026-01-02T00:00:00Z" },
			],
		});
		// One page, as gh prints it with --paginate --slurp.
		const commentsJson = JSON.stringify([
			[{ id: 11, user: { login: "bo" }, body: "Rename this", path: "src/a.ts", line: 4, created_at: "2026-01-03" }],
		]);
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const created = yield* createWorkspace(tempDir);
				const executable = yield* fakeGh(
					tempDir,
					[
						`[ "$1" = api ] && echo '${commentsJson}'`,
						`[ "$1 $2 $3" = "pr view --json" ] && echo '${foundJson}'`,
						`[ "$1 $2 $3" = "pr view 7" ] && echo '${viewJson}'`,
						"exit 0",
					].join("\n"),
				);
				const conversation = yield* Effect.flatMap(GitService, (git) =>
					git.getPullRequestConversation(created.id),
				).pipe(Effect.provideService(GhSettings, { executable }));
				return { conversation, ghLog: yield* fs.readFileString(join(tempDir, "gh.log")) };
			}),
		);
		expect(result.conversation.checks).toEqual([
			{ name: "build", state: "failing", url: "https://ci/build" },
			{ name: "deploy", state: "pending", url: null },
		]);
		expect(result.conversation.comments).toEqual([
			{ id: "IC_1", author: "ana", body: "Nice", createdAt: "2026-01-01T00:00:00Z", path: null, line: null },
		]);
		expect(result.conversation.reviews[0]).toMatchObject({ author: "ghost", state: "CHANGES_REQUESTED" });
		expect(result.conversation.reviewComments).toEqual([
			{ id: "11", author: "bo", body: "Rename this", createdAt: "2026-01-03", path: "src/a.ts", line: 4 },
		]);
		expect(result.ghLog).toContain("pr view 7 --json");
		expect(result.ghLog).toContain("api --paginate --slurp repos/{owner}/{repo}/pulls/7/comments?per_page=100");
	});

	test("reads every page of line comments, past GitHub's 100 per page", async () => {
		const page = (from: number, count: number) =>
			Array.from({ length: count }, (_, index) => ({
				id: from + index,
				user: { login: "bo" },
				body: `Comment ${from + index}`,
				path: "src/a.ts",
				line: 1,
				created_at: "2026-01-03",
			}));
		const viewJson = JSON.stringify({ number: 7, statusCheckRollup: null, comments: [], reviews: [] });
		const firstPage = JSON.stringify(page(1, 100));
		// What gh prints with --paginate --slurp: one array that holds each page's array.
		const slurped = JSON.stringify([page(1, 100), page(101, 50)]);
		const conversation = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				const executable = yield* fakeGh(
					tempDir,
					[
						`[ "$1" = api ] && case "$*" in *--paginate*--slurp*) echo '${slurped}' ;; *) echo '${firstPage}' ;; esac`,
						`[ "$1 $2 $3" = "pr view --json" ] && echo '${foundJson}'`,
						`[ "$1 $2 $3" = "pr view 7" ] && echo '${viewJson}'`,
						"exit 0",
					].join("\n"),
				);
				return yield* Effect.flatMap(GitService, (git) => git.getPullRequestConversation(created.id)).pipe(
					Effect.provideService(GhSettings, { executable }),
				);
			}),
		);
		expect(conversation.reviewComments).toHaveLength(150);
		expect(conversation.reviewComments.at(-1)?.body).toBe("Comment 150");
	});

	test("reports a branch with no pull request", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				const executable = yield* fakeGh(tempDir, 'echo "no pull requests found for branch" >&2; exit 1');
				return yield* Effect.flatMap(GitService, (git) => Effect.flip(git.getPullRequestConversation(created.id))).pipe(
					Effect.provideService(GhSettings, { executable }),
				);
			}),
		);
		expect(error._tag).toBe("PullRequestNotFoundError");
	});

	test("submits reviews with gh pr review", async () => {
		const ghLog = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const created = yield* createWorkspace(tempDir);
				const executable = yield* fakeGh(tempDir, `[ "$1 $2" = "pr view" ] && echo '${foundJson}'\nexit 0`);
				yield* Effect.gen(function* () {
					const git = yield* GitService;
					yield* git.reviewPullRequest(created.id, { verdict: "approve", body: "" });
					yield* git.reviewPullRequest(created.id, { verdict: "requestChanges", body: "Add tests" });
				}).pipe(Effect.provideService(GhSettings, { executable }));
				return yield* fs.readFileString(join(tempDir, "gh.log"));
			}),
		);
		// By number: gh would read a branch named only with digits as a pull request number.
		expect(ghLog.split("\n").filter((line) => line.startsWith("pr review"))).toEqual([
			"pr review 7 --approve",
			"pr review 7 --request-changes --body Add tests",
		]);
	});

	test("merges, deletes the branch on origin and returns the merged pull request", async () => {
		const merged = JSON.stringify({
			number: 7,
			url: "https://github.com/acme/repo/pull/7",
			title: "Add feature",
			state: "MERGED",
			isDraft: false,
			reviewDecision: "APPROVED",
			statusCheckRollup: [],
		});
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				yield* git.push(created.id);
				const executable = yield* fakeGh(
					tempDir,
					[
						`[ "$1 $2 $3 $4 $5" = "pr view 7 --json headRefName" ] && echo '{"headRefName":"feature"}' && exit 0`,
						`[ "$1 $2" = "pr view" ] && echo '${merged}'`,
						"exit 0",
					].join("\n"),
				);
				const status = yield* git
					.mergePullRequest(created.id, "squash", true)
					.pipe(Effect.provideService(GhSettings, { executable }));
				return {
					status,
					remoteBranches: yield* runGit(origin, ["branch", "--list"]),
					ghLog: yield* fs.readFileString(join(tempDir, "gh.log")),
				};
			}),
		);
		expect(result.ghLog).toContain("pr merge 7 --squash");
		expect(result.remoteBranches).toBe("");
		expect(result.status).toMatchObject({ status: "found", pullRequest: { state: "MERGED" } });
	});

	test("keeps the branch on origin when the pull request's head is another branch", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				yield* git.push(created.id);
				const executable = yield* fakeGh(
					tempDir,
					[
						`[ "$1 $2 $3 $4 $5" = "pr view 7 --json headRefName" ] && echo '{"headRefName":"other"}' && exit 0`,
						`[ "$1 $2" = "pr view" ] && echo '${foundJson}'`,
						"exit 0",
					].join("\n"),
				);
				const error = yield* Effect.flip(git.mergePullRequest(created.id, "squash", true)).pipe(
					Effect.provideService(GhSettings, { executable }),
				);
				return { error, remoteBranches: yield* runGit(origin, ["branch", "--list"]) };
			}),
		);
		expect(result.error).toMatchObject({ _tag: "RemoteBranchDeleteError", branch: "other" });
		expect(result.remoteBranches).toContain("feature");
	});

	test("refuses to read, push, open, review or merge pull requests after the worktree switched branches", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const origin = yield* addOrigin(tempDir, join(tempDir, "repo"));
				const executable = yield* fakeGh(
					tempDir,
					[
						'[ "$1" = auth ] && exit 0',
						`[ "$1 $2" = "pr view" ] && echo '${foundJson}' && exit 0`,
						'[ "$1 $2" = "pr create" ] && echo "https://github.com/acme/repo/pull/7"',
						"exit 0",
					].join("\n"),
				);
				// Someone switched branches from a terminal inside the worktree.
				yield* runGit(created.path, ["switch", "-c", "elsewhere"]);
				const errors = yield* Effect.all([
					Effect.flip(git.push(created.id)),
					Effect.flip(git.createPullRequest(created.id, { title: "t", body: "", draft: false })),
					Effect.flip(git.reviewPullRequest(created.id, { verdict: "approve", body: "" })),
					Effect.flip(git.mergePullRequest(created.id, "squash", true)),
					// gh finds the pull request of the checked-out branch, which would store another branch's URL.
					Effect.flip(git.getPullRequest(created.id)),
					Effect.flip(git.getPullRequestConversation(created.id)),
				]).pipe(Effect.provideService(GhSettings, { executable }));
				yield* runGit(created.path, ["switch", "--detach"]);
				const detached = yield* Effect.flip(git.push(created.id));
				const ghLog = yield* fs.readFileString(join(tempDir, "gh.log")).pipe(Effect.orElseSucceed(() => ""));
				return { errors, detached, ghLog, remoteBranches: yield* runGit(origin, ["branch", "--list"]) };
			}),
		);
		for (const error of result.errors) {
			expect(error).toMatchObject({ _tag: "BranchChangedError", expected: "feature", actual: "elsewhere" });
		}
		expect(result.errors[0]?.message).toBe(
			"This workspace is on elsewhere, but Octopus set it up on feature. Switch back to feature, or start a new workspace.",
		);
		expect(result.detached).toMatchObject({ _tag: "BranchChangedError", expected: "feature", actual: null });
		expect(result.remoteBranches).toBe("");
		expect(result.ghLog).not.toContain("pr create");
		expect(result.ghLog).not.toContain("pr review");
		expect(result.ghLog).not.toContain("pr merge");
		expect(result.ghLog).not.toContain("pr view");
	});

	test("reports a merge that gh refused", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				const executable = yield* fakeGh(
					tempDir,
					`[ "$1" = auth ] && exit 0\n[ "$1 $2" = "pr view" ] && echo '${foundJson}' && exit 0\nexit 1`,
				);
				return yield* Effect.flatMap(GitService, (git) =>
					Effect.flip(git.mergePullRequest(created.id, "rebase", false)),
				).pipe(Effect.provideService(GhSettings, { executable }));
			}),
		);
		expect(error._tag).toBe("PullRequestMergeError");
	});
});

describe("GitService on a branch that tracks another remote", () => {
	// Hooks that leave a mark, so the test sees whether Octopus treated the branch as a fork's.
	const addMarkingHooks = Effect.fn("addMarkingHooks")(function* (tempDir: string, repositoryPath: string) {
		const fs = yield* FileSystem.FileSystem;
		for (const hook of ["pre-commit", "pre-push"]) {
			const path = join(repositoryPath, ".git", "hooks", hook);
			yield* fs.writeFileString(path, `#!/bin/sh\ntouch "${tempDir}/${hook}-ran"\n`);
			yield* fs.chmod(path, 0o755);
		}
	});

	test("treats a branch that tracks the base repository gh resolved, such as upstream, as the project's own, and pushes it to origin", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				const repositoryPath = join(tempDir, "repo");
				const origin = yield* addOrigin(tempDir, repositoryPath);
				const upstream = join(tempDir, "upstream.git");
				yield* runGit(tempDir, ["init", "--bare", "--initial-branch=main", upstream]);
				yield* runGit(repositoryPath, ["remote", "add", "upstream", upstream]);
				// What `gh repo set-default` and gh's first question in a repository with several remotes leave.
				yield* runGit(repositoryPath, ["config", "remote.upstream.gh-resolved", "base"]);
				yield* runGit(repositoryPath, ["config", "branch.feature.remote", "upstream"]);
				yield* runGit(repositoryPath, ["config", "branch.feature.merge", "refs/heads/main"]);
				yield* addMarkingHooks(tempDir, repositoryPath);
				yield* fs.writeFileString(join(created.path, "fix.txt"), "fix\n");
				yield* git.commit(created.id, "own fix", null);
				yield* git.push(created.id);
				return {
					originBranch: yield* runGit(origin, ["log", "-1", "--format=%s", "feature"]),
					upstreamBranches: yield* runGit(upstream, ["branch", "--list"]),
					hooksRan:
						(yield* fs.exists(join(tempDir, "pre-commit-ran"))) && (yield* fs.exists(join(tempDir, "pre-push-ran"))),
				};
			}),
		);
		expect(result.originBranch).toBe("own fix");
		expect(result.upstreamBranches).toBe("");
		expect(result.hooksRan).toBe(true);
	});

	test("treats an unmarked branch that pulls from a fork's URL as a fork's, as `gh pr checkout` leaves it", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const repositoryPath = join(tempDir, "repo");
				yield* makeTestRepository(repositoryPath);
				const origin = yield* addOrigin(tempDir, repositoryPath);
				const fork = join(tempDir, "fork.git");
				yield* runGit(tempDir, ["init", "--bare", "--initial-branch=main", fork]);
				yield* runGit(repositoryPath, ["checkout", "-b", "contrib"]);
				yield* runGit(repositoryPath, ["config", "branch.contrib.remote", fork]);
				yield* runGit(repositoryPath, ["config", "branch.contrib.merge", "refs/heads/their-branch"]);
				yield* addMarkingHooks(tempDir, repositoryPath);
				const project = yield* Effect.flatMap(ProjectService, (projects) => projects.add(repositoryPath));
				const workspaces = yield* WorkspaceService;
				const created = yield* workspaces.create({ kind: "inPlace", projectId: project.id });
				yield* fs.writeFileString(join(created.path, "fix.txt"), "fix\n");
				yield* git.commit(created.id, "review fix", null);
				yield* git.push(created.id);
				return {
					created: created.fromFork,
					listed: (yield* workspaces.list(project.id)).map((workspace) => workspace.fromFork),
					forkBranch: yield* runGit(fork, ["log", "-1", "--format=%s", "their-branch"]),
					originBranches: yield* runGit(origin, ["branch", "--list"]),
					hooksRan:
						(yield* fs.exists(join(tempDir, "pre-commit-ran"))) || (yield* fs.exists(join(tempDir, "pre-push-ran"))),
					createError: yield* Effect.flip(git.createPullRequest(created.id, { title: "x", body: "", draft: false })),
				};
			}),
		);
		// The UI hides Create PR and confirms Run by this.
		expect(result.created).toBe(true);
		expect(result.listed).toEqual([true]);
		expect(result.forkBranch).toBe("review fix");
		expect(result.originBranches).toBe("");
		expect(result.hooksRan).toBe(false);
		expect(result.createError._tag).toBe("ForkPullRequestError");
	});
});

describe("GitService in a fork's workspace", () => {
	// A worktree whose branch came from a fork's pull request, as `gh pr checkout` leaves it, plus hooks that
	// would fail any commit or push they ran for.
	const forkWorkspace = Effect.fn("forkWorkspace")(function* (tempDir: string) {
		const fs = yield* FileSystem.FileSystem;
		const created = yield* createWorkspace(tempDir);
		const repositoryPath = join(tempDir, "repo");
		const fork = join(tempDir, "fork.git");
		yield* runGit(tempDir, ["init", "--bare", "--initial-branch=main", fork]);
		yield* runGit(repositoryPath, ["config", "branch.feature.octopusFromFork", "true"]);
		yield* runGit(repositoryPath, ["config", "branch.feature.remote", fork]);
		yield* runGit(repositoryPath, ["config", "branch.feature.merge", "refs/heads/their-branch"]);
		for (const hook of ["pre-commit", "pre-push"]) {
			const path = join(repositoryPath, ".git", "hooks", hook);
			yield* fs.writeFileString(path, `#!/bin/sh\ntouch "${tempDir}/${hook}-ran"\nexit 1\n`);
			yield* fs.chmod(path, 0o755);
		}
		return { created, fork, origin: yield* addOrigin(tempDir, repositoryPath) };
	});

	test("commits and pushes to the fork's branch without running hooks, and opens no pull request", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const { created, fork, origin } = yield* forkWorkspace(tempDir);
				yield* fs.writeFileString(join(created.path, "fix.txt"), "fix\n");
				yield* git.commit(created.id, "review fix", null);
				yield* git.push(created.id);
				return {
					forkBranch: yield* runGit(fork, ["log", "-1", "--format=%s", "their-branch"]),
					originBranches: yield* runGit(origin, ["branch", "--list"]),
					hooksRan:
						(yield* fs.exists(join(tempDir, "pre-commit-ran"))) || (yield* fs.exists(join(tempDir, "pre-push-ran"))),
					createError: yield* Effect.flip(git.createPullRequest(created.id, { title: "x", body: "", draft: false })),
				};
			}),
		);
		expect(result.forkBranch).toBe("review fix");
		expect(result.originBranches).toBe("");
		expect(result.hooksRan).toBe(false);
		expect(result.createError._tag).toBe("ForkPullRequestError");
	});

	test("refuses to push a fork's branch that pulls the pull request's head, since the fork takes no pushes", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const git = yield* GitService;
				const { created } = yield* forkWorkspace(tempDir);
				yield* runGit(join(tempDir, "repo"), ["config", "branch.feature.merge", "refs/pull/7/head"]);
				return yield* Effect.flip(git.push(created.id));
			}),
		);
		expect(error._tag).toBe("ForkPushNotAllowedError");
	});

	test("merges a fork's pull request and keeps its branch without an error", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const { created } = yield* forkWorkspace(tempDir);
				const executable = yield* fakeGh(
					tempDir,
					[
						`[ "$1 $2 $3 $4 $5" = "pr view 7 --json headRefName" ] && echo '{"headRefName":"their-branch"}' && exit 0`,
						`[ "$1 $2" = "pr view" ] && echo '${foundJson}'`,
						"exit 0",
					].join("\n"),
				);
				const status = yield* git
					.mergePullRequest(created.id, "squash", true)
					.pipe(Effect.provideService(GhSettings, { executable }));
				return { status, ghLog: yield* fs.readFileString(join(tempDir, "gh.log")) };
			}),
		);
		expect(result.ghLog).toContain("pr merge 7 --squash");
		expect(result.status.status).toBe("found");
	});
});

describe("GitService on an archived workspace", () => {
	test("refuses with WorkspaceArchivedError", async () => {
		const error = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const created = yield* createWorkspace(tempDir);
				yield* Effect.flatMap(WorkspaceService, (workspaces) => workspaces.archive(created.id, { force: true }));
				return yield* Effect.flip(Effect.flatMap(GitService, (git) => git.getStatus(created.id)));
			}),
		);
		expect(error._tag).toBe("WorkspaceArchivedError");
	});
});

describe("GitService diff never leaves the workspace", () => {
	test("shows a new symlink as its target and refuses paths outside", async () => {
		const result = await runServiceTest((tempDir) =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* GitService;
				const created = yield* createWorkspace(tempDir);
				yield* fs.symlink("/etc/hosts", join(created.path, "hosts-link"));
				yield* fs.writeFileString(join(tempDir, "secret.txt"), "outside\n");
				return {
					diff: yield* git.getWorkspaceDiff(created.id),
					outside: yield* git.getFileDiff(created.id, "../secret.txt"),
					absolute: yield* git.getFileDiff(created.id, "/etc/hosts"),
				};
			}),
		);
		expect(result.diff.files).toHaveLength(1);
		expect(result.diff.files[0]?.content).toEqual({
			kind: "text",
			hunks: [{ header: "@@ -0,0 +1,1 @@", lines: [{ kind: "add", oldLine: null, newLine: 1, text: "/etc/hosts" }] }],
		});
		expect(result.outside).toBeNull();
		expect(result.absolute).toBeNull();
	});
});

test("index operations preserve partial work, literal names and unrelated files", () =>
	runServiceTest((dir) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const git = yield* GitService;
			const { id, path } = yield* createWorkspace(dir);
			const name = "a*.txt";
			yield* fs.writeFileString(join(path, name), "one\n");
			yield* fs.writeFileString(join(path, "abc.txt"), "unrelated\n");
			yield* git.setFileStaged(id, name, true);
			yield* fs.writeFileString(join(path, name), "two\n");
			expect(yield* git.listIndexChanges(id)).toContainEqual({
				path: name,
				staged: true,
				unstaged: true,
				conflict: false,
			});
			expect(yield* Effect.isFailure(git.setFileStaged(id, ".", true))).toBe(true);
			yield* git.commit(id, "index only", null, true);
			expect(yield* runGit(path, ["show", `HEAD:${name}`])).toBe("one");
			expect(yield* fs.readFileString(join(path, name))).toBe("two\n");
			expect(yield* runGit(path, ["status", "--porcelain"])).toContain("?? abc.txt");
			yield* git.setFileStaged(id, name, true);
			yield* git.setFileStaged(id, name, false);
			expect(yield* runGit(path, ["diff", "--cached", "--name-only"])).toBe("");
			expect(yield* fs.readFileString(join(path, name))).toBe("two\n");
			expect(yield* Effect.isFailure(git.commit(id, "empty", null, true))).toBe(true);
		}),
	));
