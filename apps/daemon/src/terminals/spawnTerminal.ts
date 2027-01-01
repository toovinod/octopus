import { stopProcessGroup } from "../processes/stopProcessGroup.ts";
import { ProcessRegistry } from "../processes/ProcessRegistry.ts";
import { TerminalSpawnError } from "@repo/contracts/Terminal";
import { Deferred, Effect } from "effect";

// A shell on a PTY, in its own process group and session. Closing the scope sends SIGHUP to the
// whole group, then SIGKILL after the grace. Signalling only the shell is not enough: children can
// outlive a non-interactive shell.
export const spawnTerminal = Effect.fn("spawnTerminal")(function* (options: {
	readonly command: readonly [string, ...Array<string>];
	readonly env?: Record<string, string | undefined>;
	readonly cwd: string;
	readonly cols: number;
	readonly rows: number;
	readonly onData: (data: Uint8Array) => void;
}) {
	const registry = yield* ProcessRegistry;
	const drained = yield* Deferred.make<void>();
	const { terminal, shell } = yield* Effect.acquireRelease(
		Effect.try({
			try: () => {
				const terminal = new Bun.Terminal({
					exit: () => Deferred.doneUnsafe(drained, Effect.void),
					cols: options.cols,
					rows: options.rows,
					data: (_terminal, data) => options.onData(data),
				});
				// Linux needs the detached session leader to open the PTY slave after setsid.
				// Inheriting the descriptor alone leaves interactive shells without job control.
				const bootstrap = process.platform === "linux" ? 'exec 0<>/proc/self/fd/0; exec "$@"' : 'exec "$@"';
				const shell = Bun.spawn(["/bin/sh", "-c", bootstrap, "sh", ...options.command], {
					...(options.env ? { env: options.env } : {}),
					cwd: options.cwd,
					terminal,
					detached: true,
				});
				return { terminal, shell };
			},
			catch: (cause) => new TerminalSpawnError({ shell: options.command[0], cause }),
		}),
		({ terminal, shell }) =>
			Effect.gen(function* () {
				yield* stopProcessGroup(shell.pid, { signal: "SIGHUP" });
				terminal.close();
				yield* registry.remove(shell.pid);
			}),
	);
	yield* registry.add(shell.pid);
	// PTY bytes can arrive after the process exit notification. Bound the wait for inherited descriptors.
	const exited = Effect.promise(() => shell.exited).pipe(
		Effect.tap(() => Deferred.await(drained).pipe(Effect.timeoutOption("30 millis"))),
	);
	return { terminal, pid: shell.pid, exited };
});
