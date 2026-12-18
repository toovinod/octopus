import type { CliStatus } from "@repo/contracts/ProviderRegistry";
import { ClaudeAdapterConfig } from "./claude/ClaudeAdapter.ts";
import type { AgentKind } from "@repo/contracts/AgentSession";
import { CodexAdapterConfig } from "./codex/CodexAdapter.ts";
import { realpath, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { Config, Effect } from "effect";
import { homedir } from "node:os";

const version = /^\d+\.\d+\.\d+$/;
const home = homedir();
const empty: CliStatus = { installed: null, latest: null, method: "manual", state: "unknown" };
const run = async (cmd: string[], install = false) => {
	const proc = Bun.spawn(cmd, {
		cwd: home,
		stdin: "ignore",
		stdout: install ? "ignore" : "pipe",
		stderr: "ignore",
		...(!install ? { timeout: 8000 } : {}),
	});
	const output = proc.stdout ? await new Response(proc.stdout).text() : "";
	return (await proc.exited) === 0 ? output.trim() : null;
};
async function inspect(dir: string, agent: AgentKind, path: string, updateFrom: string | null): Promise<CliStatus> {
	const target = await realpath(path);
	const pkg = agent === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
	const native = agent === "claude" && target.startsWith(join(home, ".local/share/claude/versions/"));
	const npm = Bun.which("npm");
	const prefix = await realpath(dirname(dirname(path)));
	const managed =
		npm &&
		target.startsWith(join(prefix, "lib/node_modules", pkg) + "/") &&
		(await run([npm, "prefix", "-g"]).then((value) =>
			value
				? realpath(value).then(
						(resolved) => resolved === prefix,
						() => false,
					)
				: false,
		));
	const method = native ? "native" : managed ? "npm" : "manual";
	const installed = (await run([path, "--version"]))?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
	if (!installed) return empty;
	const info = { ...empty, installed, method } as const;
	let channel = "latest";
	if (native) {
		const settings = await readFile(join(dir, "settings.json"), "utf8").catch((e: NodeJS.ErrnoException) =>
			e.code === "ENOENT" ? "{}" : "null",
		);
		const parsed = JSON.parse(settings);
		if (!parsed) return info;
		if (parsed.autoUpdatesChannel === "stable") channel = "stable";
	}
	const url = native
		? `https://downloads.claude.ai/claude-code-releases/${channel}`
		: `https://registry.npmjs.org/${pkg}/latest`;
	const response = await fetch(url, { signal: AbortSignal.timeout(8000) }).catch(() => null);
	if (!response?.ok) return info;
	const body = await response.text();
	const latest: unknown = native ? body.trim() : JSON.parse(body).version;
	if (typeof latest !== "string" || !version.test(latest)) return info;
	if (Bun.semver.order(installed, latest) >= 0) return { ...info, latest, state: "current" };
	if (!updateFrom || method === "manual" || updateFrom !== installed) return { ...info, latest, state: "available" };
	// Never take an executable, package name or command from the renderer.
	const command = native ? [path, "update"] : npm ? [npm, "install", "--global", `${pkg}@${latest}`] : null;
	if (!command) return info;
	const result = await run(command, true);
	const after = (await run([path, "--version"]))?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
	return {
		...info,
		installed: after,
		latest,
		state: result !== null && after && Bun.semver.order(after, latest) >= 0 ? "current" : "failed",
	};
}
export const providerMaintenance = Effect.gen(function* () {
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
			return yield* Effect.tryPromise(() => inspect(dir, agent, path, updateFrom)).pipe(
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
