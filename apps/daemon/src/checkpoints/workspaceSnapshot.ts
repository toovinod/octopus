import { copyIndex, gitPath, splitNul } from "./workspaceCheckpoints.ts";
import { Effect, FileSystem, Option, Schema } from "effect";
import { SnapshotOmitted } from "@repo/contracts/TaskRpcs";
import { join, relative, resolve } from "node:path";
import { newId } from "../database/newId.ts";
import { runGit } from "../git/runGit.ts";

// A snapshot is a hidden commit of uncommitted work, so a reader can get its own checkout of it. Unlike a
// checkpoint it leaves untracked files out unless they are named, since one may be an unignored .env.
export class SnapshotError extends Schema.TaggedError<SnapshotError>()("SnapshotError", {
	// Busy when files kept changing, so a later try can work.
	code: Schema.Literals(["invalidInput", "busy"]),
	message: Schema.String,
}) {}

const refused = (message: string, code: SnapshotError["code"] = "invalidInput") => new SnapshotError({ code, message });
const PATHS_LISTED = 40;

// Without the repository's hooks, which could write into the workspace each time Git saves an index or a ref.
const runGitWithoutHooks = (worktree: string, args: readonly string[], env?: Record<string, string>) =>
	runGit(worktree, ["-c", "core.hooksPath=/dev/null", ...args], env);

// The commit's message keeps what was left out, so a repeated request reports the same.
const Message = Schema.fromJsonString(SnapshotOmitted);
const encodeMessage = Schema.encodeEffect(Message);
const decodeMessage = Schema.decodeUnknownOption(Message);

const savedSnapshot = Effect.fn("savedSnapshot")(function* (worktree: string, ref: string) {
	const commit = yield* runGit(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
		Effect.catchTag("GitCommandError", (error) => (error.exitCode === 1 ? Effect.succeed(null) : Effect.fail(error))),
	);
	if (commit === null) return null;
	const omitted = decodeMessage(yield* runGit(worktree, ["show", "--no-patch", "--format=%b", commit]));
	if (Option.isNone(omitted)) return yield* refused("The saved snapshot is not readable. Use a new requestId.");
	return { commit, omitted: omitted.value };
});

const untrackedFiles = (worktree: string, env: Record<string, string>, paths: readonly string[] = []) =>
	runGit(worktree, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths], env).pipe(
		Effect.map(splitNul),
	);

// The named paths Git does not track yet. Git's own list decides, as it holds no ignored file, no folder and
// nothing behind a symbolic link or inside a nested repository.
const pathsToAdd = Effect.fn("pathsToAdd")(function* (
	worktree: string,
	include: readonly string[],
	env: Record<string, string>,
) {
	const fs = yield* FileSystem.FileSystem;
	const paths = include.map((path) => relative(worktree, resolve(worktree, path)));
	const literal = paths.map((path) => `:(literal)${path}`);
	for (const [index, path] of paths.entries())
		if (path === "" || path === ".." || path.startsWith("../"))
			return yield* refused(`Cannot include ${JSON.stringify(include[index])}: it is outside the workspace.`);
	const untracked = new Set(yield* untrackedFiles(worktree, env, literal));
	const tracked = new Set(
		splitNul(yield* runGit(worktree, ["ls-files", "--stage", "-z", "--", ...literal], env))
			.filter((entry) => !entry.startsWith("160000 "))
			.map((entry) => entry.slice(entry.indexOf("\t") + 1)),
	);
	for (const path of paths) {
		if (untracked.has(path) || tracked.has(path)) continue;
		const file = join(worktree, path);
		const reason = !(yield* fs.exists(file))
			? "it does not exist"
			: (yield* fs.stat(file)).type === "Directory"
				? "it is a folder. Name its files"
				: "it is ignored, inside a nested repository or behind a symbolic link";
		return yield* refused(`Cannot include ${JSON.stringify(path)}: ${reason}.`);
	}
	return literal.filter((_, index) => untracked.has(paths[index] ?? ""));
});

const changedSubmodules = Effect.fn("changedSubmodules")(function* (worktree: string, env: Record<string, string>) {
	const entries = splitNul(
		yield* runGit(
			worktree,
			[
				"--no-optional-locks",
				"status",
				"--porcelain=v2",
				"-z",
				"--no-renames",
				"--untracked-files=no",
				"--ignore-submodules=none",
			],
			env,
		),
	);
	// "1 XY S<commit><modified><untracked> mH mI mW hH hI path". Only the submodule's commit is in the snapshot.
	return entries.flatMap((entry) => {
		const fields = entry.split(" ");
		return /^S.(M.|.U)$/.test(fields[2] ?? "") ? [fields.slice(8).join(" ")] : [];
	});
});

const writeCapturedTree = Effect.fn("writeCapturedTree")(function* (
	worktree: string,
	include: readonly string[],
	env: { GIT_INDEX_FILE: string },
) {
	// From the real index each time. One left by an earlier pass has lost any file that was briefly missing.
	yield* copyIndex(worktree, env.GIT_INDEX_FILE);
	yield* runGitWithoutHooks(worktree, ["add", "--update"], env);
	const added = include.length ? yield* pathsToAdd(worktree, include, env) : [];
	if (added.length) yield* runGitWithoutHooks(worktree, ["add", "--", ...added], env);
	return yield* runGitWithoutHooks(worktree, ["write-tree"], env);
});

// Whether capturing the same paths now would give the same files as the snapshot.
export const matchesSnapshot = Effect.fn("matchesSnapshot")(function* (
	worktree: string,
	commit: string,
	include: readonly string[],
) {
	const fs = yield* FileSystem.FileSystem;
	const temporary = yield* gitPath(worktree, `octopus-index-${yield* newId}`);
	const tree = yield* writeCapturedTree(worktree, include, { GIT_INDEX_FILE: temporary }).pipe(
		// A named file that is gone can no longer be captured.
		Effect.catchTag("SnapshotError", () => Effect.succeed(null)),
		Effect.ensuring(Effect.ignore(fs.remove(temporary, { force: true }))),
	);
	return tree === (yield* runGit(worktree, ["rev-parse", "--verify", `${commit}^{tree}`]));
});

// Saves every change to tracked files and the named untracked ones as a commit on HEAD, without touching the
// files, the index or the branch. Once the ref exists its commit is returned unchanged.
export const captureSnapshot = Effect.fn("captureSnapshot")(function* (
	worktree: string,
	ref: string,
	include: readonly string[],
) {
	const existing = yield* savedSnapshot(worktree, ref);
	if (existing) return existing;
	const fs = yield* FileSystem.FileSystem;
	const temporary = yield* gitPath(worktree, `octopus-index-${yield* newId}`);
	const env = { GIT_INDEX_FILE: temporary };
	const { head, tree, omitted } = yield* Effect.gen(function* () {
		const capture = Effect.gen(function* () {
			const tree = yield* writeCapturedTree(worktree, include, env);
			return { head: yield* runGit(worktree, ["rev-parse", "--verify", "HEAD"]), tree };
		});
		const same = (a: Effect.Success<typeof capture>, b: Effect.Success<typeof capture>) =>
			a.head === b.head && a.tree === b.tree;
		// Files can change while Git reads them. Two equal captures in a row show a state that really existed.
		const first = yield* capture;
		let last = yield* capture;
		if (!same(first, last)) {
			const previous = last;
			last = yield* capture;
			if (!same(previous, last))
				return yield* refused(
					"Files keep changing in this workspace. Wait for edits to finish, then try again.",
					"busy",
				);
		}
		const untracked = yield* untrackedFiles(worktree, env);
		const submodules = yield* changedSubmodules(worktree, env);
		return {
			...last,
			omitted: { untracked: untracked.slice(0, PATHS_LISTED), untrackedCount: untracked.length, submodules },
		};
	}).pipe(Effect.ensuring(Effect.ignore(fs.remove(temporary, { force: true }))));
	const commit = yield* runGit(worktree, [
		"-c",
		"user.name=Octopus",
		"-c",
		"user.email=octopus@localhost",
		"commit-tree",
		"--no-gpg-sign",
		tree,
		"-p",
		head,
		"-m",
		"Octopus snapshot",
		"-m",
		yield* encodeMessage(omitted).pipe(Effect.orDie),
	]);
	return yield* runGitWithoutHooks(worktree, ["update-ref", ref, commit, ""]).pipe(
		Effect.as({ commit, omitted }),
		// A retry of the same request can save its snapshot first. Both then use that one.
		Effect.catchTag("GitCommandError", (error) =>
			savedSnapshot(worktree, ref).pipe(
				Effect.flatMap((saved) => (saved ? Effect.succeed(saved) : Effect.fail(error))),
			),
		),
	);
});

// What a checkout made from HEAD will not have.
export const uncommittedFiles = Effect.fn("uncommittedFiles")(function* (worktree: string) {
	const entries = splitNul(
		yield* runGit(worktree, [
			"--no-optional-locks",
			"status",
			"--porcelain=v1",
			"-z",
			"--no-renames",
			"--untracked-files=all",
			"--ignore-submodules=none",
		]),
	);
	return { changed: entries.slice(0, PATHS_LISTED).map((entry) => entry.slice(3)), changedCount: entries.length };
});
