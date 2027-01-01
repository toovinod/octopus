import { captureSnapshot, uncommittedFiles } from "./workspaceSnapshot.ts";
import { deleteCheckpoints, snapshotRef } from "./workspaceCheckpoints.ts";
import { makeTestRepository } from "../testing/makeTestRepository.ts";
import { runInTempDir } from "../testing/runServiceTest.ts";
import { SecureRandom } from "effect/crypto";
import { Effect, FileSystem } from "effect";
import { runGit } from "../git/runGit.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";

const ref = snapshotRef("workspace", "request");
const fixture = Effect.fn("fixture")(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	const repo = yield* makeTestRepository(join(dir, "repo"));
	const write = (path: string, text: string) => fs.writeFileString(join(repo, path), text);
	return { fs, repo, write };
});
const inRepository = <A, E>(
	body: (
		f: Effect.Success<ReturnType<typeof fixture>>,
	) => Effect.Effect<A, E, Effect.Services<ReturnType<typeof fixture>> | SecureRandom.SecureRandom>,
) => runInTempDir((dir) => fixture(dir).pipe(Effect.flatMap(body), Effect.provide(SecureRandom.layerWebCrypto)));

test("holds tracked changes and named files, and leaves the workspace byte-identical", () =>
	inRepository(({ fs, repo, write }) =>
		Effect.gen(function* () {
			yield* write(".gitignore", ".env.local\n");
			yield* write("staged.txt", "old\n");
			yield* write("deleted.txt", "old\n");
			yield* runGit(repo, ["add", "."]);
			yield* runGit(repo, ["commit", "-m", "files"]);
			yield* write("staged.txt", "staged\n");
			yield* write("new-staged.txt", "new\n");
			yield* runGit(repo, ["add", "staged.txt", "new-staged.txt"]);
			// Same size and second as the commit, which a copied index with a fresh timestamp would miss.
			yield* write("README.md", "jello\n");
			yield* fs.remove(join(repo, "deleted.txt"));
			yield* write("notes [1].txt", "named\n");
			yield* write(".env", "SECRET=1\n");
			yield* write(".env.local", "SECRET=2\n");
			// A nested repository without commits, which makes `git add --all` fail.
			yield* fs.makeDirectory(join(repo, "nested"));
			yield* runGit(join(repo, "nested"), ["init"]);
			const state = Effect.gen(function* () {
				return {
					index: Buffer.from(yield* fs.readFile(join(repo, ".git/index"))).toString("hex"),
					head: yield* fs.readFileString(join(repo, ".git/HEAD")),
					branch: yield* runGit(repo, ["rev-parse", "main"]),
					status: yield* runGit(repo, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]),
					readme: yield* fs.readFileString(join(repo, "README.md")),
				};
			});
			const before = yield* state;
			const { commit, omitted } = yield* captureSnapshot(repo, ref, ["notes [1].txt"]);
			expect(yield* state).toEqual(before);
			expect((yield* fs.readDirectory(join(repo, ".git"))).filter((name) => name.startsWith("octopus-index"))).toEqual(
				[],
			);

			expect(yield* runGit(repo, ["rev-parse", `${commit}^`])).toBe(before.branch);
			expect((yield* runGit(repo, ["ls-tree", "-r", "--name-only", commit])).split("\n")).toEqual([
				".gitignore",
				"README.md",
				"new-staged.txt",
				"notes [1].txt",
				"staged.txt",
			]);
			expect(yield* runGit(repo, ["show", `${commit}:README.md`])).toBe("jello");
			expect(yield* runGit(repo, ["show", `${commit}:staged.txt`])).toBe("staged");
			expect(omitted).toEqual({ untracked: [".env", "nested/"], untrackedCount: 2, submodules: [] });
		}),
	));

test("a repeated capture returns the first commit and notice until the workspace is removed", () =>
	inRepository(({ repo, write }) =>
		Effect.gen(function* () {
			yield* write("README.md", "first\n");
			yield* Effect.forEach(
				Array.from({ length: 45 }, (_, i) => `extra-${String(i).padStart(2, "0")}`),
				(name) => write(name, ""),
			);
			const [first, racing] = yield* Effect.all([captureSnapshot(repo, ref, []), captureSnapshot(repo, ref, [])], {
				concurrency: "unbounded",
			});
			expect(racing).toEqual(first);
			expect(first.omitted.untracked).toHaveLength(40);
			expect(first.omitted.untrackedCount).toBe(45);
			yield* write("README.md", "second\n");
			yield* write("later.txt", "");
			expect(yield* captureSnapshot(repo, ref, [])).toEqual(first);
			expect(yield* runGit(repo, ["for-each-ref", "--format=%(refname)", "refs/octopus"])).toBe(ref);
			yield* deleteCheckpoints(repo, "workspace");
			expect(yield* runGit(repo, ["for-each-ref", "refs/octopus"])).toBe("");
		}),
	));

test("refuses included paths that are not plain untracked files of the workspace", () =>
	inRepository(({ fs, repo, write }) =>
		Effect.gen(function* () {
			yield* write(".gitignore", ".env\n");
			yield* write(".env", "SECRET=1\n");
			yield* write("../outside.txt", "outside\n");
			yield* fs.makeDirectory(join(repo, "folder"));
			yield* write("folder/file.txt", "");
			yield* fs.symlink(join(repo, ".."), join(repo, "link"));
			yield* fs.makeDirectory(join(repo, "nested"));
			yield* runGit(join(repo, "nested"), ["init"]);
			yield* write("nested/file.txt", "");
			for (const [path, reason] of [
				[".env", "ignored"],
				["../outside.txt", "outside the workspace"],
				[join(repo, "../outside.txt"), "outside the workspace"],
				["link/outside.txt", "symbolic link"],
				["folder", "folder"],
				["nested", "folder"],
				["nested/file.txt", "nested repository"],
				["missing.txt", "does not exist"],
				[".git/config", "ignored"],
			] as const) {
				const error = yield* Effect.flip(captureSnapshot(repo, ref, [path]));
				expect(error._tag).toBe("SnapshotError");
				expect(error.message).toContain(reason);
			}
			expect(yield* runGit(repo, ["for-each-ref", "refs/octopus"])).toBe("");
		}),
	));

test("runs no repository hook and keeps a tracked file that was missing for a moment", () =>
	inRepository(({ fs, repo, write }) =>
		Effect.gen(function* () {
			for (const hook of ["post-index-change", "reference-transaction"])
				yield* write(`.git/hooks/${hook}`, "#!/bin/sh\necho ran > hook-ran.txt\n").pipe(
					Effect.andThen(fs.chmod(join(repo, ".git/hooks", hook), 0o755)),
				);
			// The filter puts README.md back while Git reads the other file, after it already saw README.md missing.
			yield* write(".gitattributes", "z.txt filter=restore\n");
			yield* write("z.txt", "one\n");
			yield* runGit(repo, ["-c", "core.hooksPath=/dev/null", "add", "."]);
			yield* runGit(repo, ["-c", "core.hooksPath=/dev/null", "commit", "-m", "files"]);
			yield* runGit(repo, ["config", "filter.restore.clean", "echo back > README.md; cat"]);
			yield* fs.remove(join(repo, "hook-ran.txt"), { force: true });
			yield* fs.remove(join(repo, "README.md"));
			yield* write("z.txt", "changed\n");
			const { commit } = yield* captureSnapshot(repo, ref, []);
			expect(yield* runGit(repo, ["show", `${commit}:README.md`])).toBe("back");
			expect(yield* fs.exists(join(repo, "hook-ran.txt"))).toBe(false);
		}),
	));

test("names submodules with uncommitted changes", () =>
	inRepository(({ repo, write, fs }) =>
		Effect.gen(function* () {
			const library = yield* makeTestRepository(join(repo, "../library"));
			yield* runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", library, "my lib"]);
			yield* runGit(repo, ["commit", "-m", "submodule"]);
			expect((yield* captureSnapshot(repo, ref, [])).omitted.submodules).toEqual([]);
			yield* fs.writeFileString(join(repo, "my lib/README.md"), "changed\n");
			yield* write("README.md", "changed\n");
			const { omitted } = yield* captureSnapshot(repo, snapshotRef("workspace", "next"), []);
			expect(omitted).toEqual({ untracked: [], untrackedCount: 0, submodules: ["my lib"] });
			expect(yield* uncommittedFiles(repo)).toEqual({ changed: ["README.md", "my lib"], changedCount: 2 });
		}),
	));

test("fails instead of saving a mixed state while files keep changing", () =>
	inRepository(({ repo, write }) =>
		Effect.gen(function* () {
			// The clean filter runs each time Git reads the file, and changes it again, like an agent still editing.
			yield* runGit(repo, ["config", "filter.busy.clean", "cat; echo x >> busy.txt"]);
			yield* write(".gitattributes", "busy.txt filter=busy\n");
			yield* write("busy.txt", "start\n");
			yield* runGit(repo, ["add", "."]);
			yield* runGit(repo, ["commit", "-m", "busy"]);
			const error = yield* Effect.flip(captureSnapshot(repo, ref, []));
			expect(error.message).toContain("keep changing");
			expect(yield* runGit(repo, ["for-each-ref", "refs/octopus"])).toBe("");
		}),
	));
