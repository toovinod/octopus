import {
	NotAGitRepositoryError,
	Project,
	ProjectAlreadyAddedError,
	ProjectCreateError,
	ProjectFolderExistsError,
	ProjectFolderNotFoundError,
	ProjectHasActiveWorkspacesError,
	ProjectNotFoundError,
} from "@repo/contracts/Project";
import { type GitCommandError, type GitSpawnError, runGit } from "../git/runGit.ts";
import { Context, Effect, FileSystem, Layer, PubSub, Stream } from "effect";
import { detectDefaultBranch } from "./detectDefaultBranch.ts";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import { project, workspace } from "../database/schema.ts";
import type { ChildProcessSpawner } from "effect/process";
import type { SecureRandom } from "effect/crypto";
import { nowIso } from "../database/nowIso.ts";
import { newId } from "../database/newId.ts";
import { and, asc, eq } from "drizzle-orm";
import { basename, join } from "node:path";

const normalizeScript = (script: string | null) => script?.trim() || null;

// For the first commit of a new project on a machine where git has no identity yet.
const FALLBACK_IDENTITY = {
	GIT_AUTHOR_NAME: "Octopus",
	GIT_AUTHOR_EMAIL: "octopus@localhost",
	GIT_COMMITTER_NAME: "Octopus",
	GIT_COMMITTER_EMAIL: "octopus@localhost",
};

export class ProjectService extends Context.Service<ProjectService>()("octopus/daemon/projects/ProjectService", {
	make: Effect.gen(function* () {
		const database = yield* LocalDatabase;
		const fs = yield* FileSystem.FileSystem;
		const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom>();
		// Running agents keep the trust they started with, so the sessions hear when a project loses it.
		const trustRevocations = yield* PubSub.unbounded<string>();

		const get = Effect.fn("ProjectService.get")(function* (projectId: string) {
			const [row] = yield* database.query((db) => db.select().from(project).where(eq(project.id, projectId)));
			if (row === undefined) {
				return yield* new ProjectNotFoundError({ projectId });
			}
			return new Project(row);
		});

		const add = Effect.fn("ProjectService.add")(function* (path: string, initialize = false, withoutGit = false) {
			if (!(yield* fs.exists(path).pipe(Effect.orDie))) {
				return yield* new ProjectFolderNotFoundError({ path });
			}
			// A folder inside a repository becomes a project for the whole repository.
			const repository = yield* runGit(path, ["rev-parse", "--show-toplevel"]).pipe(
				Effect.catchTag("GitCommandError", () =>
					Effect.gen(function* () {
						if (!initialize && !withoutGit) return yield* new NotAGitRepositoryError({ path });
						// Refuse bare repositories, damaged metadata and linked worktrees. Never remove user files on failure.
						const failed = (cause: unknown) =>
							Effect.logWarning("Could not initialize the project folder", cause).pipe(
								Effect.andThen(Effect.fail(new ProjectCreateError({ path }))),
							);
						const names = yield* fs.readDirectory(path).pipe(Effect.catchTag("PlatformError", failed));
						if (
							names.some((name) => name.toLowerCase() === ".git") ||
							(names.includes("HEAD") && names.includes("objects"))
						)
							return yield* new NotAGitRepositoryError({ path });
						if (withoutGit) return null;
						yield* runGit(path, ["init", "--template=", "--initial-branch=main"]).pipe(
							Effect.catchTag("GitCommandError", failed),
						);
						return yield* runGit(path, ["rev-parse", "--show-toplevel"]).pipe(
							Effect.catchTag("GitCommandError", failed),
						);
					}),
				),
			);
			const resolveFolder = fs.realPath(path).pipe(
				Effect.tapError((cause) => Effect.logWarning("Could not resolve the project folder", cause)),
				Effect.mapError(() => new ProjectFolderNotFoundError({ path })),
			);
			const repositoryPath = repository ?? (yield* resolveFolder);
			const [existing] = yield* database.query((db) =>
				db.select().from(project).where(eq(project.path, repositoryPath)),
			);
			if (initialize && !withoutGit && existing?.kind !== "folder") {
				// A parent that became a repository since would be added beside this folder's project, which would stay as it was.
				const folder = yield* resolveFolder;
				if (folder !== repositoryPath) {
					const added = yield* database.query((db) =>
						db.$count(project, and(eq(project.path, folder), eq(project.kind, "folder"))),
					);
					if (added > 0) return yield* new ProjectAlreadyAddedError({ path: folder });
				}
			}
			if (existing?.kind === "folder" && initialize && !withoutGit && repository !== null) {
				const defaultBranch = yield* detectDefaultBranch(repository);
				const branch = (yield* runGit(repository, ["branch", "--show-current"])) || "HEAD";
				const [updated] = yield* database.query((db) =>
					db.transaction((tx) =>
						Effect.gen(function* () {
							const rows = yield* tx
								.update(project)
								.set({ kind: "git", defaultBranch })
								.where(and(eq(project.id, existing.id), eq(project.kind, "folder")))
								.returning();
							if (rows.length)
								yield* tx
									.update(workspace)
									.set({ branch, baseBranch: defaultBranch })
									.where(eq(workspace.projectId, existing.id));
							return rows;
						}),
					),
				);
				if (updated) return new Project(updated);
			}
			if (existing) {
				return yield* new ProjectAlreadyAddedError({ path: repositoryPath });
			}
			const row = {
				id: yield* newId,
				name: basename(repositoryPath),
				path: repositoryPath,
				kind: repository === null ? "folder" : "git",
				defaultBranch: repository === null ? "" : yield* detectDefaultBranch(repository),
				setupScript: null,
				runScript: null,
				trusted: false,
				createdAt: yield* nowIso,
			} satisfies typeof project.$inferSelect;
			yield* database.query((db) => db.insert(project).values(row));
			yield* Effect.logInfo("Added project").pipe(Effect.annotateLogs({ projectId: row.id, path: row.path }));
			return new Project(row);
		}, Effect.provide(services));

		const list = database
			.query((db) => db.select().from(project).orderBy(asc(project.createdAt)))
			.pipe(Effect.map((rows) => rows.map((row) => new Project(row))));

		const remove = Effect.fn("ProjectService.remove")(function* (projectId: string) {
			// Count and delete in one transaction so no workspace can appear in between.
			const outcome = yield* database.query((db) =>
				db.transaction((tx) =>
					Effect.gen(function* () {
						const found = yield* tx.$count(project, eq(project.id, projectId));
						const activeWorkspaces = yield* tx.$count(
							workspace,
							and(eq(workspace.projectId, projectId), eq(workspace.status, "active")),
						);
						if (found > 0 && activeWorkspaces === 0) {
							yield* tx.delete(project).where(eq(project.id, projectId));
						}
						return { found, activeWorkspaces };
					}),
				),
			);
			if (outcome.found === 0) {
				return yield* new ProjectNotFoundError({ projectId });
			}
			if (outcome.activeWorkspaces > 0) {
				return yield* new ProjectHasActiveWorkspacesError({
					projectId,
					activeWorkspaces: outcome.activeWorkspaces,
				});
			}
		});

		const updateScripts = Effect.fn("ProjectService.updateScripts")(function* (
			projectId: string,
			scripts: {
				readonly setupScript: string | null;
				readonly runScript: string | null;
			},
		) {
			const [row] = yield* database.query((db) =>
				db
					.update(project)
					.set({
						setupScript: normalizeScript(scripts.setupScript),
						runScript: normalizeScript(scripts.runScript),
					})
					.where(eq(project.id, projectId))
					.returning(),
			);
			if (row === undefined) {
				return yield* new ProjectNotFoundError({ projectId });
			}
			return new Project(row);
		});

		const setTrust = Effect.fn("ProjectService.setTrust")(function* (projectId: string, trusted: boolean) {
			const [row] = yield* database.query((db) =>
				db.update(project).set({ trusted }).where(eq(project.id, projectId)).returning(),
			);
			if (row === undefined) {
				return yield* new ProjectNotFoundError({ projectId });
			}
			if (!trusted) yield* PubSub.publish(trustRevocations, projectId);
			return new Project(row);
		});

		const create = Effect.fn("ProjectService.create")(function* (parentPath: string, name: string) {
			if (!(yield* fs.exists(parentPath).pipe(Effect.orDie))) {
				return yield* new ProjectFolderNotFoundError({ path: parentPath });
			}
			const path = join(parentPath, name);
			if (yield* fs.exists(path).pipe(Effect.orDie)) {
				return yield* new ProjectFolderExistsError({ path });
			}
			yield* fs.makeDirectory(path).pipe(Effect.orDie);
			const giveUp = (cause: GitCommandError | GitSpawnError) =>
				Effect.logError("Could not create a repository", cause).pipe(
					// The folder is new and holds nothing of the user's, so it goes too.
					Effect.andThen(
						fs
							.remove(path, { recursive: true })
							.pipe(
								Effect.catchTag("PlatformError", (error) =>
									Effect.logWarning("Could not remove the unfinished project", error),
								),
							),
					),
					Effect.andThen(Effect.fail(new ProjectCreateError({ path }))),
				);
			yield* Effect.gen(function* () {
				yield* runGit(path, ["init", "--initial-branch=main"]);
				// `git var` fails when git cannot find or guess who the user is.
				const identity = yield* runGit(path, ["var", "GIT_COMMITTER_IDENT"]).pipe(
					Effect.as({}),
					Effect.catchTag("GitCommandError", (cause) =>
						Effect.logWarning("git has no identity, so Octopus signs the empty first commit", cause).pipe(
							Effect.as(FALLBACK_IDENTITY),
						),
					),
				);
				// Signing could wait for a gpg passphrase nobody sees, and an empty commit needs no signature.
				yield* runGit(
					path,
					["-c", "commit.gpgsign=false", "commit", "--allow-empty", "--message", "Initial commit"],
					identity,
				);
			}).pipe(Effect.provide(services), Effect.catchTags({ GitCommandError: giveUp, GitSpawnError: giveUp }));
			return yield* add(path);
		});

		return {
			get,
			add,
			create,
			list,
			remove,
			updateScripts,
			setTrust,
			trustRevoked: Stream.fromPubSub(trustRevocations),
		};
	}),
}) {
	static readonly layer = Layer.effect(ProjectService, ProjectService.make);
}
