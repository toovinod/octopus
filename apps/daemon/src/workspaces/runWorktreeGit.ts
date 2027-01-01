import { Effect, Semaphore } from "effect";
import { runGit } from "../git/runGit.ts";

const lines = new Map<string, Semaphore.Semaphore>();

// Waits for the repository's line, for several git commands that must see the same list of worktrees.
// `repositoryPath` must be the project's own path, so that every caller waits in the same line.
export const inWorktreeLine = <A, E, R>(repositoryPath: string, effect: Effect.Effect<A, E, R>) =>
	Effect.suspend(() => {
		const line = lines.get(repositoryPath) ?? Semaphore.makeUnsafe(1);
		lines.set(repositoryPath, line);
		return line.withPermit(effect);
	});

// Runs a git command that reads or changes a repository's list of worktrees, one at a time per repository. Git
// 2.48.1 fails with "failed to read .git/worktrees/<name>/commondir" when another command is halfway through adding
// one.
export const runWorktreeGit = (repositoryPath: string, args: ReadonlyArray<string>) =>
	inWorktreeLine(repositoryPath, runGit(repositoryPath, args));
