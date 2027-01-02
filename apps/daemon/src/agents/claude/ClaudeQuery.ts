import {
	type EffortLevel,
	type Options,
	type PermissionMode,
	query,
	type SDKUserMessage,
	type SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { Context, Duration, Layer } from "effect";

export const ClaudeRequestSettings = Context.Reference<{
	// How long Claude Code may take to start or to answer a control request. Requests wait for it to start,
	// and that runs the user's hooks and plugins first, so a slow machine needs well over a few seconds.
	readonly timeout: Duration.Duration;
}>("octopus/daemon/agents/claude/ClaudeRequestSettings", {
	defaultValue: () => ({ timeout: Duration.seconds(60) }),
});

// One running query. Messages are left unknown on purpose: the adapter decodes the fields it
// uses with Schema, so a fake in tests can send plain objects.
export interface ClaudeQueryRun {
	readonly messages: AsyncIterable<unknown>;
	initializationResult(): Promise<unknown>;
	interrupt(): Promise<unknown>;
	setModel(model: string): Promise<void>;
	setEffort(effort: EffortLevel | null): Promise<void>;
	setPermissionMode(mode: PermissionMode): Promise<void>;
	supportedCommands(): Promise<ReadonlyArray<SlashCommand>>;
	close(): void;
}

export class ClaudeQuery extends Context.Service<
	ClaudeQuery,
	{
		start(params: { readonly prompt: AsyncIterable<SDKUserMessage>; readonly options: Options }): ClaudeQueryRun;
	}
>()("octopus/daemon/agents/claude/ClaudeQuery") {
	static readonly layer = Layer.succeed(
		ClaudeQuery,
		ClaudeQuery.of({
			start: (params) => {
				const run = query(params);
				return {
					messages: run,
					initializationResult: () => run.initializationResult(),
					interrupt: () => run.interrupt(),
					setModel: (model) => run.setModel(model),
					setEffort: (effortLevel) => run.applyFlagSettings({ effortLevel }),
					setPermissionMode: (mode) => run.setPermissionMode(mode),
					supportedCommands: () => run.supportedCommands(),
					close: () => run.close(),
				};
			},
		}),
	);
}

// Keep stdin open only for the SDK initialization handshake. Never submit a prompt.
export async function discoverClaudeModels(options: Options, signal: AbortSignal) {
	const controller = new AbortController();
	const stop = () => controller.abort();
	signal.addEventListener("abort", stop, { once: true });
	const prompt = async function* (): AsyncGenerator<SDKUserMessage> {
		if (!controller.signal.aborted)
			await new Promise<void>((resolve) =>
				controller.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
	};
	const run = query({
		prompt: prompt(),
		options: { ...options, tools: [], settingSources: [], persistSession: false, abortController: controller },
	});
	return Promise.resolve()
		.then(() => run.supportedModels())
		.finally(() => {
			signal.removeEventListener("abort", stop);
			stop();
			run.close();
		});
}
