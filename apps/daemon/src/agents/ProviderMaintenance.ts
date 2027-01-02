import { AgentProbeSettings } from "../sessions/AgentProbeSettings.ts";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { CliStatus } from "@repo/contracts/ProviderRegistry";
import { ClaudeAdapterConfig } from "./claude/ClaudeAdapter.ts";
import { Config, Duration, Effect, FileSystem } from "effect";
import type { AgentKind } from "@repo/contracts/AgentSession";
import { CodexAdapterConfig } from "./codex/CodexAdapter.ts";
import { collectText } from "../git/runGit.ts";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

const version = /^\d+\.\d+\.\d+$/;
const home = homedir();
const empty: CliStatus = { installed: null, latest: null, method: "manual", state: "unknown" };
// Allow the installer time to download packages, but always release the per-agent update lock.
const run = Effect.fn("ProviderMaintenance.run")(
	function* (executable: string, args: string[], install: boolean) {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const handle = yield* spawner.spawn(
			ChildProcess.make(executable, args, {
				cwd: home,
				stdin: "ignore",
				stderr: "ignore",
				stdout: install ? "ignore" : "pipe",
				forceKillAfter: "2 seconds",
			}),
		);
		const [output, exitCode] = yield* Effect.all(
			[install ? Effect.succeed({ text: "", cut: false }) : collectText(handle.stdout, 4096), handle.exitCode],
			{ concurrency: "unbounded" },
		);
		if (exitCode !== 0) {
			yield* Effect.logWarning("Provider CLI command failed").pipe(Effect.annotateLogs({ exitCode }));
			return null;
		}
		if (output.cut)
			return yield* Effect.logWarning("Provider CLI probe exceeded its output limit").pipe(Effect.as(null));
		return output.text.trim();
	},
	Effect.scoped,
	Effect.interruptible,
	(effect, _executable, _args, install) =>
		Effect.flatMap(AgentProbeSettings, ({ timeout }) =>
			Effect.timeout(effect, install ? "5 minutes" : Duration.min(timeout, Duration.seconds(8))),
		),
);

async function latestVersion(dir: string, native: boolean, pkg: string, signal: AbortSignal) {
	let channel = "latest";
	if (native) {
		const settings = await readFile(join(dir, "settings.json"), { encoding: "utf8", signal }).catch(
			(e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? "{}" : Promise.reject(e)),
		);
		const parsed = JSON.parse(settings);
		if (!parsed) return null;
		if (parsed.autoUpdatesChannel === "stable") channel = "stable";
	}
	const url = native
		? `https://downloads.claude.ai/claude-code-releases/${channel}`
		: `https://registry.npmjs.org/${pkg}/latest`;
	const response = await fetch(url, { signal });
	if (!response.ok) return null;
	const body = await response.text();
	const latest: unknown = native ? body.trim() : JSON.parse(body).version;
	return latest;
}
const inspect = Effect.fn("ProviderMaintenance.inspect")(function* (
	dir: string,
	agent: AgentKind,
	path: string,
	updateFrom: string | null,
) {
	const fs = yield* FileSystem.FileSystem;
	const target = yield* fs.realPath(path);
	const pkg = agent === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
	const native = agent === "claude" && target.startsWith(join(home, ".local/share/claude/versions/"));
	const npm = Bun.which("npm");
	const prefix = yield* fs.realPath(dirname(dirname(path)));
	const globalPrefix =
		npm && target.startsWith(join(prefix, "lib/node_modules", pkg) + "/")
			? yield* run(npm, ["prefix", "-g"], false)
			: null;
	const managed =
		globalPrefix &&
		(yield* fs
			.realPath(globalPrefix)
			.pipe(
				Effect.catchTag("PlatformError", (cause) =>
					Effect.logWarning("Could not verify npm prefix", cause).pipe(Effect.as(null)),
				),
			)) === prefix;
	const method = native ? "native" : managed ? "npm" : "manual";
	const installed = (yield* run(path, ["--version"], false))?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
	if (!installed) return empty;
	const info = { ...empty, installed, method } as const;
	const latest = yield* Effect.tryPromise((signal) => latestVersion(dir, native, pkg, signal)).pipe(
		Effect.interruptible,
		Effect.timeout("8 seconds"),
		Effect.catch((cause) => Effect.logWarning("Could not check for a CLI update", cause).pipe(Effect.as(null))),
	);
	if (typeof latest !== "string" || !version.test(latest)) return info;
	if (Bun.semver.order(installed, latest) >= 0) return { ...info, latest, state: "current" } as const;
	if (!updateFrom || method === "manual" || updateFrom !== installed)
		return { ...info, latest, state: "available" } as const;
	// Never take an executable, package name or command from the renderer.
	const result = native
		? yield* run(path, ["update"], true)
		: npm
			? yield* run(npm, ["install", "--global", `${pkg}@${latest}`], true)
			: null;
	const after = (yield* run(path, ["--version"], false))?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
	return {
		...info,
		installed: after,
		latest,
		state: result !== null && after && Bun.semver.order(after, latest) >= 0 ? "current" : "failed",
	} satisfies CliStatus;
});
export const providerMaintenance = Effect.gen(function* () {
	const services = yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>();
	// The CLI uses its default directory when no override is configured.
	const dir = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(Effect.orElseSucceed(() => join(home, ".claude")));
	const codex = yield* CodexAdapterConfig;
	const claude = yield* ClaudeAdapterConfig;
	const updating = new Set<AgentKind>();
	const starting = new Set<string>();
	const check = (agent: AgentKind, updateFrom: string | null, inUse: () => boolean) =>
		Effect.gen(function* () {
			const path = Bun.which((agent === "codex" ? codex : claude).executable);
			if (!path) return { ...empty, state: "missing" } as const;
			if (updating.has(agent) || (updateFrom && (inUse() || [...starting].some((k) => k.startsWith(agent + ":")))))
				return { ...empty, state: "busy" } as const;
			if (updateFrom) updating.add(agent);
			return yield* inspect(dir, agent, path, updateFrom).pipe(
				Effect.provide(services),
				Effect.tapError((cause) => Effect.logWarning("Provider CLI maintenance failed", cause)),
				Effect.orElseSucceed(() => ({ ...empty, state: updateFrom ? "failed" : "unknown" }) as CliStatus),
				Effect.ensuring(
					Effect.sync(() => {
						if (updateFrom) updating.delete(agent);
					}),
				),
			);
		}).pipe(Effect.uninterruptible);
	return { check, starting, updating };
});
