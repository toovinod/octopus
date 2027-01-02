import type {
	CanUseTool,
	Options,
	PermissionResult,
	PermissionUpdate,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ConfigProvider, Duration, Effect, Fiber, Layer, Option, Redacted, Stream } from "effect";
import { ClaudeAdapter, ClaudeAdapterConfig, sessionAllowRules } from "./ClaudeAdapter.ts";
import type { AgentSessionHandle, StartSessionInput } from "../AgentAdapter.ts";
import { testProcessRegistry } from "../../testing/testProcessRegistry.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ClaudeRequestSettings, ClaudeQuery } from "./ClaudeQuery.ts";
import { TurnWatchdogSettings } from "../makeAgentSession.ts";
import type { AgentEvent } from "@repo/contracts/AgentEvent";
import { afterAll, describe, expect, test } from "bun:test";
import { userMessage } from "../../testing/userMessage.ts";
import { BunServices } from "@effect/platform-bun";
import { join } from "node:path";
import { tmpdir } from "node:os";

const newSession: StartSessionInput = {
	cwd: "/repo",
	model: "claude-opus-4-5",
	effort: null,
	mode: "ask",
	trustProjectSettings: false,
	auth: { mode: "subscription" },
};

const bashSuggestion: PermissionUpdate = {
	type: "addRules",
	rules: [{ toolName: "Bash", ruleContent: "bun test" }],
	behavior: "allow",
	destination: "session",
};

// A scripted stand-in for the SDK's query(). "approve" in a message asks for a Bash
// approval, and "session" adds a permission suggestion so allowForSession is offered.
const startedWith: Array<Options> = [];
const settingsChanges: Array<unknown> = [];
const prompts: Array<SDKUserMessage> = [];
// How many Stops claude had taken when it started a turn of its own for a queued steer.
const stopsBeforeSteerTurn: Array<number> = [];

const settingsChanged = Promise.withResolvers<void>();

const makeFakeQuery = (permissions: Array<PermissionResult>) =>
	ClaudeQuery.of({
		start: ({ prompt, options }) => {
			startedWith.push(options);
			let resolveInterrupt = () => {};
			let interrupts = 0;
			// The steers a Stop leaves in claude's queue, which its receipt lists once claude has read the steer.
			let stillQueued = Promise.resolve<Array<string>>([]);
			const interruptCount = async (count: number) => {
				while (interrupts < count) await new Promise((resolve) => setTimeout(resolve, 5));
			};
			let turn = 0;
			// Recorded from claude 2.1.332 resuming a session whose transcript was deleted: it answers before reading
			// any message, then exits.
			const missingSession = `No conversation found with session ID: ${options.resume}`;
			async function* messages() {
				if (options.resume === "claude-gone" || options.resume === "claude-gone-later") {
					// Holds its answer until the chat's settings change, so the change lands on this run.
					if (options.resume === "claude-gone-later") await settingsChanged.promise;
					yield {
						type: "result",
						subtype: "error_during_execution",
						is_error: true,
						uuid: "result-gone",
						errors: [missingSession],
					};
					throw new Error(`Claude Code returned an error result: ${missingSession}`);
				}
				const input = prompt[Symbol.asyncIterator]();
				for await (const user of { [Symbol.asyncIterator]: () => input }) {
					prompts.push(user);
					turn++;
					const text = typeof user.message.content === "string" ? user.message.content : "";
					if (turn === 1) {
						yield {
							type: "system",
							subtype: "init",
							session_id: options.resume ?? "claude-new",
						};
					}
					if (text === "/clear") {
						// Recorded from claude 2.1.332: /clear starts a new session and announces it like the first one.
						yield { type: "system", subtype: "init", session_id: `claude-cleared-${turn}` };
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("steer, then stop")) {
						// Not recorded; it follows the SDK's documented interrupt receipt. A Stop while the steer waits in
						// claude's queue ends the running turn and lists the steer as still queued, and claude then runs
						// the steer as a turn of its own, which takes a Stop only once it runs.
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_s1", content: [{ type: "text", text: "1, 2, 3" }] },
						};
						const read = Promise.withResolvers<Array<string>>();
						stillQueued = read.promise;
						const steer = await input.next();
						if (steer.done) return;
						prompts.push(steer.value);
						// "unlisted" stands for a steer claude took into the stopped turn after all.
						const listed = !text.includes("unlisted");
						read.resolve(steer.value.uuid === undefined || !listed ? [] : [steer.value.uuid]);
						await interruptCount(1);
						stillQueued = Promise.resolve([]);
						yield {
							type: "result",
							subtype: "error_during_execution",
							uuid: "result-s1",
							user_message_uuid: user.uuid,
						};
						stopsBeforeSteerTurn.push(interrupts);
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_s2", content: [{ type: "text", text: "4, 5" }] },
						};
						if (listed) await interruptCount(2);
						stopsBeforeSteerTurn.push(interrupts);
						yield {
							type: "result",
							subtype: listed ? "error_during_execution" : "success",
							uuid: "result-s2",
							user_message_uuid: steer.value.uuid,
						};
						continue;
					}
					if (text.includes("steer mid-tool")) {
						// Recorded from claude 2.1.358: a message sent while a tool runs joins the running turn, whose one
						// result names the message that started it and lists both.
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_s1", content: [{ type: "text", text: "Running" }] },
						};
						const steer = await input.next();
						if (steer.done) return;
						prompts.push(steer.value);
						yield {
							type: "result",
							subtype: "success",
							uuid: "result-s1",
							user_message_uuid: user.uuid,
							user_message_uuids: [user.uuid, steer.value.uuid],
						};
						continue;
					}
					if (text.includes("steer me")) {
						// Recorded from claude 2.1.332: a message sent while a turn streams, or just after its last
						// assistant message, runs as its own turn with its own result after the running one's.
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_s1", content: [{ type: "text", text: "1, 2, 3" }] },
						};
						const steer = await input.next();
						if (steer.done) return;
						prompts.push(steer.value);
						yield { type: "result", subtype: "success", uuid: "result-s1", user_message_uuid: user.uuid };
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_s2", content: [{ type: "text", text: "1, 2, 3, DONE" }] },
						};
						yield { type: "result", subtype: "success", uuid: "result-s2", user_message_uuid: steer.value.uuid };
						continue;
					}
					if (text.includes("think")) {
						// Recorded from claude 2.1.331 with summarized thinking: the thinking block and the
						// reply share a message id, and each arrives as its own assistant message.
						const delta = (index: number, delta: object) => ({
							type: "stream_event",
							parent_tool_use_id: null,
							event: { type: "content_block_delta", index, delta },
						});
						yield {
							type: "stream_event",
							parent_tool_use_id: null,
							event: { type: "message_start", message: { id: "msg_t" } },
						};
						yield delta(0, { type: "thinking_delta", thinking: "Split 17 by 23", estimated_tokens: null });
						yield delta(0, { type: "thinking_delta", thinking: " into parts.", estimated_tokens: null });
						yield delta(0, { type: "signature_delta", signature: "sig" });
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: {
								id: "msg_t",
								content: [{ type: "thinking", thinking: "Split 17 by 23 into parts.", signature: "sig" }],
							},
						};
						yield delta(1, { type: "text_delta", text: "391" });
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_t", content: [{ type: "text", text: "391" }] },
						};
						// With display "omitted" a thinking block has no text.
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_u", content: [{ type: "thinking", thinking: "", signature: "sig" }] },
						};
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					yield {
						type: "stream_event",
						parent_tool_use_id: null,
						event: { type: "message_start", message: { id: "msg_1" } },
					};
					yield {
						type: "stream_event",
						parent_tool_use_id: null,
						event: {
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: "Hi" },
						},
					};
					yield {
						type: "assistant",
						parent_tool_use_id: null,
						message: { id: "msg_1", content: [{ type: "text", text: "Hi" }] },
					};
					if (text.includes("leave plan mode")) {
						yield { type: "system", subtype: "status", status: null, permissionMode: "default" };
					}
					if (text.includes("usage")) {
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: {
								id: "msg_2",
								model: "claude-opus-5-5",
								content: [],
								usage: {
									input_tokens: 10,
									output_tokens: 5,
									cache_creation_input_tokens: 100,
									cache_read_input_tokens: 1000,
								},
							},
						};
						yield {
							type: "rate_limit_event",
							rate_limit_info: {
								status: "allowed_warning",
								resetsAt: 1700000000,
								rateLimitType: "five_hour",
								utilization: 0.8,
							},
						};
						yield {
							type: "result",
							subtype: "success",
							uuid: `result-${turn}`,
							modelUsage: { "claude-opus-5-5": { contextWindow: 200000 } },
						};
						continue;
					}
					if (text.includes("rate limit")) {
						// Not recorded; it follows the SDK's types. Both plan windows are used up unless the limit is a short one.
						const rejected = (rateLimitType: string, resetsAt: number) => ({
							type: "rate_limit_event",
							rate_limit_info: { status: "rejected", resetsAt, rateLimitType },
						});
						if (!text.includes("short")) {
							// Another model's window, which does not hold this chat.
							yield rejected("seven_day_sonnet", 4103308800);
							yield rejected("seven_day", 4102963200);
							yield rejected("five_hour", 4102444800);
						}
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							error: "rate_limit",
							message: { id: "msg_2", content: [{ type: "text", text: "Limit reached" }] },
						};
						yield {
							type: "result",
							subtype: "success",
							is_error: true,
							result: "Limit reached",
							uuid: `result-${turn}`,
						};
						continue;
					}
					if (text.includes("bad key")) {
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							error: "authentication_failed",
							message: { id: "msg_2", content: [{ type: "text", text: "Invalid API key · Please run /login" }] },
						};
						yield { type: "result", subtype: "success", is_error: true, uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("revoked")) {
						yield {
							type: "result",
							subtype: "error_during_execution",
							uuid: `result-${turn}`,
							errors: ['API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'],
						};
						continue;
					}
					if (text.includes("flood")) {
						// With the four events above, these fill the session's 256-event buffer exactly, so the
						// reader takes the result and then blocks delivering turn.completed.
						for (let index = 0; index < 252; index++) {
							yield {
								type: "stream_event",
								parent_tool_use_id: null,
								event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "." } },
							};
						}
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("abort")) {
						// The SDK aborts a permission request it no longer needs, for example when the turn ends.
						const controller = new AbortController();
						const permission = options.canUseTool?.(
							"Bash",
							{ command: "bun test" },
							{ signal: controller.signal, toolUseID: "toolu_2", requestId: "req_2" },
						);
						await new Promise((resolve) => setTimeout(resolve, 20));
						controller.abort();
						const result = await permission;
						if (result) permissions.push(result);
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("subagent")) {
						// A Task subagent works on its own: only its frames arrive, each marked with the Task's tool use.
						for (let index = 0; index < 4; index++) {
							await new Promise((resolve) => setTimeout(resolve, 100));
							yield {
								type: "assistant",
								parent_tool_use_id: "toolu_task",
								message: { id: `msg_sub${index}`, content: [{ type: "text", text: "Searching" }] },
							};
						}
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("ask me")) {
						const input = {
							questions: [
								{
									question: "Which database?",
									header: "Database",
									options: [
										{ label: "SQLite", description: "Local file" },
										{ label: "Postgres", description: "Server" },
									],
									multiSelect: false,
								},
								{
									question: "Which checks?",
									header: "Checks",
									options: [
										{ label: "Lint", description: "Biome" },
										{ label: "Tests", description: "bun test" },
									],
									multiSelect: true,
								},
							],
						};
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_q", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input }] },
						};
						const permission = await options.canUseTool?.("AskUserQuestion", input, {
							signal: new AbortController().signal,
							toolUseID: "toolu_q",
							requestId: "req_q",
						});
						if (!permission) return;
						permissions.push(permission);
						yield {
							type: "user",
							parent_tool_use_id: null,
							message: { content: [{ type: "tool_result", tool_use_id: "toolu_q", content: "Answered." }] },
						};
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("plan the work")) {
						// Claude Code passes the plan file's contents in the tool's input.
						const input = { plan: "1. Add tests\n2. Fix the bug", planFilePath: "/home/.claude/plans/fix.md" };
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: { id: "msg_p", content: [{ type: "tool_use", id: "toolu_p", name: "ExitPlanMode", input }] },
						};
						const permission = await options.canUseTool?.("ExitPlanMode", input, {
							signal: new AbortController().signal,
							toolUseID: "toolu_p",
							requestId: "req_p",
						});
						if (!permission) return;
						permissions.push(permission);
						if (permission.behavior === "allow") {
							yield {
								type: "user",
								parent_tool_use_id: null,
								message: {
									content: [{ type: "tool_result", tool_use_id: "toolu_p", content: "User has approved your plan." }],
								},
							};
						}
						yield { type: "result", subtype: "success", uuid: `result-${turn}` };
						continue;
					}
					if (text.includes("approve")) {
						const input = { command: "bun test" };
						yield {
							type: "assistant",
							parent_tool_use_id: null,
							message: {
								id: "msg_1",
								content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input }],
							},
						};
						const interrupted = new Promise<void>((resolve) => {
							resolveInterrupt = resolve;
						});
						const request: Parameters<CanUseTool>[2] = {
							signal: new AbortController().signal,
							toolUseID: "toolu_1",
							requestId: "req_1",
							title: "Run bun test",
							suggestions: text.includes("session") ? [bashSuggestion] : [],
						};
						const permission = await options.canUseTool?.("Bash", input, request);
						if (!permission) return;
						permissions.push(permission);
						if (permission.behavior === "deny" && permission.interrupt) {
							await interrupted;
							yield {
								type: "result",
								subtype: "error_during_execution",
								uuid: `result-${turn}`,
							};
							continue;
						}
						yield {
							type: "user",
							parent_tool_use_id: null,
							message: {
								content: [
									{
										type: "tool_result",
										tool_use_id: "toolu_1",
										content: "3 pass",
									},
								],
							},
						};
					}
					yield { type: "result", subtype: "success", uuid: `result-${turn}` };
				}
			}
			return {
				messages: messages(),
				initializationResult: async () => {
					if (options.resume?.startsWith("claude-gone"))
						throw new Error(`Claude Code returned an error result: ${missingSession}`);
				},
				interrupt: async () => {
					const receipt = { still_queued: await stillQueued };
					interrupts++;
					resolveInterrupt();
					return receipt;
				},
				setModel: async (model) => void settingsChanges.push({ model }),
				setEffort: async (effort) => void settingsChanges.push({ effort }),
				setPermissionMode: async (permissionMode) => {
					// Like a claude that refuses to bypass permissions.
					if (permissionMode === "bypassPermissions") throw new Error("refused");
					settingsChanges.push({ permissionMode });
					settingsChanged.resolve();
				},
				supportedCommands: async () => [
					{ name: "review", description: "Review the branch", argumentHint: "" },
					{ name: "fix-issue", description: "Fix a GitHub issue", argumentHint: "<number>" },
				],
				close: () => {},
			};
		},
	});

const fakeClaude = `${import.meta.dir}/fixtures/fakeClaude.ts`;

// Stands in for ~/.claude, so no test reads the real user's settings.
const claudeConfigDir = mkdtempSync(join(tmpdir(), "octopus-claude-config-"));

afterAll(() => rmSync(claudeConfigDir, { recursive: true, force: true }));

const runWithClaude = <A, E>(
	program: Effect.Effect<A, E, ClaudeAdapter>,
	permissions: Array<PermissionResult> = [],
	executable = fakeClaude,
) =>
	program.pipe(
		Effect.provide(
			ClaudeAdapter.layer.pipe(
				Layer.provide(Layer.succeed(ClaudeQuery, makeFakeQuery(permissions))),
				Layer.provide(testProcessRegistry),
				Layer.provide(BunServices.layer),
			),
		),
		Effect.provideService(ClaudeAdapterConfig, { executable }),
		Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLAUDE_CONFIG_DIR: claudeConfigDir } }))),
		Effect.runPromise,
	);

const runSession = <A, E>(
	program: (handle: AgentSessionHandle) => Effect.Effect<A, E>,
	options: {
		input?: StartSessionInput;
		permissions?: Array<PermissionResult>;
	} = {},
) =>
	runWithClaude(
		Effect.gen(function* () {
			const claude = yield* ClaudeAdapter;
			return yield* program(yield* claude.startSession(options.input ?? newSession));
		}).pipe(Effect.scoped),
		options.permissions,
	);

const takeUntil = (handle: AgentSessionHandle, type: AgentEvent["type"]) =>
	handle.events.pipe(
		Stream.takeUntil((event) => event.type === type),
		Stream.runCollect,
	);

describe("ClaudeAdapter", () => {
	test("an unresponsive SDK initialization fails the session and stops the CLI", async () => {
		const executable = join(claudeConfigDir, "stalled-claude");
		writeFileSync(executable, '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 60\n', { mode: 0o700 });
		const error = await Effect.gen(function* () {
			const claude = yield* ClaudeAdapter;
			const handle = yield* claude.startSession({ ...newSession, cwd: claudeConfigDir });
			return yield* Stream.runDrain(handle.events);
		}).pipe(
			Effect.scoped,
			Effect.provide(
				ClaudeAdapter.layer.pipe(
					Layer.provide(ClaudeQuery.layer),
					Layer.provide(testProcessRegistry),
					Layer.provide(BunServices.layer),
				),
			),
			Effect.provideService(ClaudeAdapterConfig, { executable }),
			Effect.provideService(ClaudeRequestSettings, { timeout: Duration.millis(1500) }),
			Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLAUDE_CONFIG_DIR: claudeConfigDir } }))),
			Effect.timeout("4 seconds"),
			Effect.flip,
			Effect.runPromise,
		);
		const pid = Number(await Bun.file(`${executable}.pid`).text());
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).toThrow();
		expect(error).toMatchObject({ _tag: "AgentProcessError", cause: { _tag: "TimeoutError" } });
	});

	test("reports the login from claude auth status", async () => {
		const status = await runWithClaude(
			Effect.gen(function* () {
				const claude = yield* ClaudeAdapter;
				return yield* claude.checkAuth({ mode: "subscription" });
			}),
		);
		expect(status).toEqual({ status: "loggedIn", account: "dev@example.com" });
	});

	test("offers a Claude subscription as well as an API key", async () => {
		const modes = await runWithClaude(Effect.map(ClaudeAdapter, (claude) => claude.authModes));
		expect(modes).toEqual(["apiKey", "subscription"]);
	});

	test("checks the CLI's own login, not an API key in the daemon's environment", async () => {
		process.env.ANTHROPIC_API_KEY = "sk-from-shell";
		const status = await runWithClaude(
			Effect.flatMap(ClaudeAdapter, (claude) => claude.checkAuth({ mode: "subscription" })),
		).finally(() => {
			delete process.env.ANTHROPIC_API_KEY;
		});
		expect(status).toEqual({ status: "loggedIn", account: "dev@example.com" });
	});

	test("checks the claude.ai login, not an apiKeyHelper from claude's settings file", async () => {
		process.env.FAKE_CLAUDE_API_KEY_HELPER = "1";
		const status = await runWithClaude(
			Effect.flatMap(ClaudeAdapter, (claude) => claude.checkAuth({ mode: "subscription" })),
		).finally(() => {
			delete process.env.FAKE_CLAUDE_API_KEY_HELPER;
		});
		expect(status).toEqual({ status: "loggedIn", account: "dev@example.com" });
	});

	test.each(["key", "helper"])("a %s that flag settings cannot turn off is not claude's own sign-in", async (kind) => {
		process.env.FAKE_CLAUDE_MANAGED = kind;
		const status = await runWithClaude(
			Effect.flatMap(ClaudeAdapter, (claude) => claude.checkAuth({ mode: "subscription" })),
		).finally(() => {
			delete process.env.FAKE_CLAUDE_MANAGED;
		});
		expect(status).toEqual({ status: "loggedOut" });
	});

	test("subscription mode never hands claude another credential, API host or cloud provider from the environment", async () => {
		const printed = await runSession(() =>
			Effect.promise(async () => {
				const spawnClaude = startedWith.at(-1)?.spawnClaudeCodeProcess;
				if (spawnClaude === undefined) return "no spawn hook";
				const child = spawnClaude({
					command: "sh",
					args: [
						"-c",
						'printf "%s|%s|%s|%s|%s|%s" "$ANTHROPIC_API_KEY" "$ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_BASE_URL" "$CLAUDE_CODE_USE_BEDROCK" "$CLAUDE_CODE_USE_VERTEX" "$KEEP"',
					],
					cwd: "/",
					env: {
						PATH: "/bin:/usr/bin",
						ANTHROPIC_API_KEY: "sk-shell",
						ANTHROPIC_AUTH_TOKEN: "tok",
						ANTHROPIC_BASE_URL: "https://proxy.example.com",
						CLAUDE_CODE_USE_BEDROCK: "1",
						CLAUDE_CODE_USE_VERTEX: "1",
						KEEP: "kept",
					},
					signal: new AbortController().signal,
				});
				let text = "";
				for await (const chunk of child.stdout) text += String(chunk);
				return text;
			}),
		);
		expect(printed).toBe("|||||kept");
	});

	describe("credentials in claude's settings files", () => {
		const writeSettings = (dir: string, settings: unknown) => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
		};
		const settingsFor = async (input: Partial<StartSessionInput>) => {
			await runSession(() => Effect.void, { input: { ...newSession, ...input } });
			return startedWith.at(-1)?.settings;
		};
		const project = () => mkdtempSync(join(tmpdir(), "octopus-claude-project-"));
		const cleanUp = () => rmSync(join(claudeConfigDir, "settings.json"), { force: true });

		test("subscription mode empties only the ones they set, so claude's tools never see the rest as set but empty", async () => {
			const cwd = project();
			writeSettings(claudeConfigDir, { env: { ANTHROPIC_BASE_URL: "https://proxy.example.com", EDITOR: "vim" } });
			writeSettings(join(cwd, ".claude"), { env: { CLAUDE_CODE_USE_BEDROCK: "1" }, apiKeyHelper: "print-key" });
			const settings = await settingsFor({ cwd, trustProjectSettings: true }).finally(cleanUp);
			expect(settings).toEqual({ apiKeyHelper: "", env: { ANTHROPIC_BASE_URL: "", CLAUDE_CODE_USE_BEDROCK: "" } });
		});

		test("subscription mode empties nothing when they set no credential", async () => {
			expect(await settingsFor({})).toEqual({ env: {} });
		});

		test("an untrusted project's settings are not read, as claude does not read them either", async () => {
			const cwd = project();
			writeSettings(join(cwd, ".claude"), { env: { ANTHROPIC_AUTH_TOKEN: "tok" } });
			expect(await settingsFor({ cwd, trustProjectSettings: false })).toEqual({ env: {} });
		});

		test("API key mode empties no env value, only an apiKeyHelper that would replace its key", async () => {
			writeSettings(claudeConfigDir, { env: { ANTHROPIC_AUTH_TOKEN: "tok" }, apiKeyHelper: "print-key" });
			const settings = await settingsFor({ auth: { mode: "apiKey", apiKey: Redacted.make("sk-test") } }).finally(
				cleanUp,
			);
			expect(settings).toEqual({ apiKeyHelper: "", env: {} });
		});
	});

	describe("sign-in", () => {
		const login = <A, E>(program: (claude: ClaudeAdapter["Service"]) => Effect.Effect<A, E>) =>
			runWithClaude(Effect.flatMap(ClaudeAdapter, program));

		test.each([
			[undefined, "https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=abc"],
			["claudeai", "https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=abc"],
			["console", "https://platform.claude.com/oauth/authorize?code=true&client_id=test&state=abc"],
			["sso", "https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=abc&login_method=sso"],
		] as const)("the %s sign-in runs its own flag and returns the link claude prints", async (method, link) => {
			expect(await login((claude) => claude.startLogin(method))).toBe(link);
		});

		test("a sign-in never sees an API key from the daemon's environment", async () => {
			const before = process.env.ANTHROPIC_API_KEY;
			process.env.ANTHROPIC_API_KEY = "sk-from-the-shell";
			try {
				expect(await login((claude) => claude.startLogin("console"))).toContain("platform.claude.com");
			} finally {
				if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
				else process.env.ANTHROPIC_API_KEY = before;
			}
		});

		test.each([
			"http://claude.ai/oauth/authorize?code=true",
			"https://claude.ai.example.com/oauth/authorize?code=true",
			"https://evilclaude.ai/oauth/authorize?code=true",
			"https://claude.ai@example.com/oauth/authorize?code=true",
		])("a link claude does not sign in at is not offered (%s)", async (link) => {
			const executable = join(mkdtempSync(join(tmpdir(), "octopus-claude-link-")), "claude");
			writeFileSync(executable, `#!/bin/sh\necho '${link} '\nexec sleep 5\n`, { mode: 0o700 });
			const outcome = await runWithClaude(
				Effect.flatMap(ClaudeAdapter, (claude) => claude.startLogin().pipe(Effect.timeoutOption("700 millis"))),
				[],
				executable,
			);
			expect(Option.isNone(outcome)).toBe(true);
		});

		test.each([
			["good-code", true],
			["bad-code", false],
		])("a pasted code (%s) finishes the sign-in and reports how it ended", async (code, success) => {
			const results = await login((claude) =>
				Effect.gen(function* () {
					const watched = yield* claude.loginResults.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
					yield* Effect.sleep("20 millis");
					yield* claude.startLogin();
					yield* claude.submitLoginCode(code);
					return yield* Fiber.join(watched);
				}),
			);
			expect(results).toEqual([{ success }]);
		});

		test("a claude that stops before showing a link reports its exit code, not what it printed", async () => {
			const error = await runWithClaude(
				Effect.flatMap(ClaudeAdapter, (claude) => Effect.flip(claude.startLogin())),
				[],
				`${import.meta.dir}/fixtures/brokenLoginClaude.ts`,
			);
			expect(error).toMatchObject({ _tag: "AgentProcessError", cause: { exitCode: 1 } });
			expect(JSON.stringify(error)).not.toContain("Raw mode");
		});

		test("a code with no sign-in waiting for it is refused", async () => {
			const error = await login((claude) => Effect.flip(claude.submitLoginCode("good-code")));
			expect(error._tag).toBe("LoginNotPendingError");
		});
	});

	test("maps SDK messages and learns the session id from the first turn", async () => {
		const [id, events] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("hi"));
				const id = yield* handle.nativeSessionId;
				return [id, yield* takeUntil(handle, "turn.completed")] as const;
			}),
		);
		expect(id).toBe("claude-new");
		expect(events).toEqual([
			{ type: "user.message", itemId: "message-hi", text: "hi", attachments: [] },
			{ type: "session.started", nativeSessionId: "claude-new" },
			{ type: "message.delta", itemId: "msg_1:0", text: "Hi" },
			{ type: "message.completed", itemId: "msg_1:0", text: "Hi" },
			{
				type: "turn.completed",
				turnId: "result-1",
				result: { status: "completed" },
			},
		]);
	});

	test("a subagent that works longer than the idle timeout keeps its turn alive", async () => {
		const events = await runWithClaude(
			Effect.gen(function* () {
				const claude = yield* ClaudeAdapter;
				const handle = yield* claude.startSession(newSession);
				yield* handle.sendMessage(userMessage("subagent"));
				return yield* takeUntil(handle, "turn.completed");
			}).pipe(
				Effect.scoped,
				Effect.provideService(TurnWatchdogSettings, {
					idleTimeout: Duration.millis(250),
					interruptGrace: Duration.millis(100),
				}),
			),
		);
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test("streams summarized thinking and stores it under the block's own item id", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("think"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(startedWith.at(-1)?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(events.filter((event) => event.type !== "user.message" && event.type !== "session.started")).toEqual([
			{ type: "reasoning.delta", itemId: "msg_t:0", text: "Split 17 by 23" },
			{ type: "reasoning.delta", itemId: "msg_t:0", text: " into parts." },
			{ type: "reasoning.completed", itemId: "msg_t:0", text: "Split 17 by 23 into parts." },
			{ type: "message.delta", itemId: "msg_t:1", text: "391" },
			{ type: "message.completed", itemId: "msg_t:1", text: "391" },
			{ type: "turn.completed", turnId: "result-1", result: { status: "completed" } },
		]);
	});

	test("round-trips an approval and allows it for the session", async () => {
		const permissions: Array<PermissionResult> = [];
		const [requested, rest] = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("approve for the session"));
					const before = yield* takeUntil(handle, "approval.requested");
					yield* handle.respondToApproval("toolu_1", "allowForSession");
					return [before.slice(-2), yield* takeUntil(handle, "turn.completed")];
				}),
			{ permissions },
		);
		expect(requested).toEqual([
			{
				type: "tool.started",
				itemId: "toolu_1",
				tool: { kind: "command", command: "bun test", cwd: null },
			},
			{
				type: "approval.requested",
				requestId: "toolu_1",
				itemId: "toolu_1",
				kind: "command",
				summary: "Run bun test",
				reason: null,
				choices: ["allowOnce", "allowForSession", "deny"],
			},
		]);
		expect(rest).toEqual([
			{
				type: "approval.resolved",
				requestId: "toolu_1",
				outcome: "allowForSession",
			},
			{
				type: "tool.completed",
				itemId: "toolu_1",
				tool: { kind: "command", command: "bun test", cwd: null },
				status: "completed",
				output: "3 pass",
			},
			{
				type: "turn.completed",
				turnId: "result-1",
				result: { status: "completed" },
			},
		]);
		expect(permissions).toEqual([
			{
				behavior: "allow",
				updatedInput: { command: "bun test" },
				updatedPermissions: [bashSuggestion],
			},
		]);
	});

	test("shows ExitPlanMode as a plan, and approving it switches the mode as Claude Code's plan prompt does", async () => {
		const permissions: Array<PermissionResult> = [];
		const [proposed, next, rest] = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("plan the work"));
					const before = yield* takeUntil(handle, "plan.proposed");
					const next = yield* handle.respondToPlan("toolu_p", { type: "approve", mode: "acceptEdits" });
					return [
						before.filter((event) => event.type !== "message.delta"),
						next,
						yield* takeUntil(handle, "turn.completed"),
					];
				}),
			{ permissions, input: { ...newSession, trustProjectSettings: true } },
		);
		expect(proposed.filter((event) => event.type === "tool.started")).toEqual([]);
		expect(proposed.at(-1)).toEqual({
			type: "plan.proposed",
			requestId: "toolu_p",
			itemId: "toolu_p",
			text: "1. Add tests\n2. Fix the bug",
			choices: ["auto", "acceptEdits", "ask", "fullAccess"],
		});
		expect(next).toEqual(Option.none());
		expect(rest).toEqual([
			{ type: "plan.resolved", requestId: "toolu_p", outcome: { type: "approve", mode: "acceptEdits" } },
			{ type: "turn.completed", turnId: "result-1", result: { status: "completed" } },
		]);
		expect(permissions).toEqual([
			{
				behavior: "allow",
				updatedInput: { plan: "1. Add tests\n2. Fix the bug", planFilePath: "/home/.claude/plans/fix.md" },
				updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
			},
		]);
	});

	test("keeps Claude planning with the user's feedback, and offers no full access on an untrusted project", async () => {
		const permissions: Array<PermissionResult> = [];
		const choices = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("plan the work"));
					const proposed = (yield* takeUntil(handle, "plan.proposed")).at(-1);
					yield* handle.respondToPlan("toolu_p", { type: "revise", feedback: "Use a queue instead." });
					yield* takeUntil(handle, "turn.completed");
					return proposed?.type === "plan.proposed" ? proposed.choices : [];
				}),
			{ permissions },
		);
		expect(choices).toEqual(["auto", "acceptEdits", "ask"]);
		expect(permissions).toEqual([{ behavior: "deny", message: "Use a queue instead." }]);
	});

	test("shows AskUserQuestion as questions and answers it the way Claude Code's own prompt does", async () => {
		const permissions: Array<PermissionResult> = [];
		const events = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("ask me"));
					const asked = yield* takeUntil(handle, "question.asked");
					yield* handle.answerQuestion("toolu_q", { q0: ["Use DuckDB"], q1: ["Lint", "Tests"] });
					return [...asked, ...(yield* takeUntil(handle, "turn.completed"))];
				}),
			{ permissions },
		);
		expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([]);
		expect(events.find((event) => event.type === "question.asked")).toEqual({
			type: "question.asked",
			requestId: "toolu_q",
			itemId: "toolu_q",
			questions: [
				{
					id: "q0",
					header: "Database",
					question: "Which database?",
					options: [
						{ label: "SQLite", description: "Local file" },
						{ label: "Postgres", description: "Server" },
					],
					multiSelect: false,
					allowsOther: true,
					secret: false,
				},
				{
					id: "q1",
					header: "Checks",
					question: "Which checks?",
					options: [
						{ label: "Lint", description: "Biome" },
						{ label: "Tests", description: "bun test" },
					],
					multiSelect: true,
					allowsOther: true,
					secret: false,
				},
			],
		});
		expect(permissions).toEqual([
			{
				behavior: "allow",
				updatedInput: expect.objectContaining({
					answers: { "Which database?": "Use DuckDB", "Which checks?": "Lint, Tests" },
				}),
			},
		]);
	});

	test("stopping the turn tells Claude the questions went unanswered", async () => {
		const permissions: Array<PermissionResult> = [];
		await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("ask me"));
					yield* takeUntil(handle, "question.asked");
					yield* handle.interrupt;
					yield* takeUntil(handle, "turn.completed");
				}),
			{ permissions },
		);
		expect(permissions).toEqual([{ behavior: "deny", message: "The user did not answer the questions." }]);
	});

	test("a used up plan marks the failed turn with the last reset, and a short rate limit does not", async () => {
		const [short, plan] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("short rate limit"));
				const short = yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("rate limit"));
				return [short, yield* takeUntil(handle, "turn.completed")];
			}),
		);
		const failed = { status: "failed", message: "Limit reached" };
		expect(short?.at(-1)).toHaveProperty("result", failed);
		expect(plan?.at(-1)).toHaveProperty("result", { ...failed, limit: { resetsAt: "2100-01-07T00:00:00.000Z" } });
		expect(plan?.filter((event) => event.type === "rateLimit.updated")).toMatchObject([
			{ window: "7 days (Sonnet)", status: "rejected", model: "sonnet" },
			{ window: "7 days", status: "rejected" },
			{ window: "5 hours", status: "rejected" },
		]);
	});

	test("an account that pays per use has no plan limit to wait for", async () => {
		const events = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("rate limit"));
					return yield* takeUntil(handle, "turn.completed");
				}),
			{ input: { ...newSession, auth: { mode: "subscription", payPerUse: true } } },
		);
		expect(events.at(-1)).toHaveProperty("result", { status: "failed", message: "Limit reached" });
		expect(events.some((event) => event.type === "rateLimit.updated")).toBe(false);
	});

	test("rejects allowForSession when the SDK offers no session rule", async () => {
		const error = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("approve"));
				yield* takeUntil(handle, "approval.requested");
				return yield* Effect.flip(handle.respondToApproval("toolu_1", "allowForSession"));
			}),
		);
		expect(error._tag).toBe("ApprovalChoiceError");
	});

	test("interrupt denies the pending approval, then interrupts the query", async () => {
		const permissions: Array<PermissionResult> = [];
		const events = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("approve"));
					yield* takeUntil(handle, "approval.requested");
					yield* handle.interrupt;
					return yield* takeUntil(handle, "turn.completed");
				}),
			{ permissions },
		);
		expect(events).toEqual([
			{ type: "approval.resolved", requestId: "toolu_1", outcome: "cancelled" },
			// Claude cut the tool off, so it never sends its result. It ends with the turn instead of running forever.
			{
				type: "tool.completed",
				itemId: "toolu_1",
				tool: { kind: "command", command: "bun test", cwd: null },
				status: "failed",
				output: null,
			},
			{
				type: "turn.completed",
				turnId: "result-1",
				result: { status: "interrupted" },
			},
		]);
		expect(permissions).toMatchObject([{ behavior: "deny", interrupt: true }]);
	});

	test("an interrupt that lands after a turn ended does not mark the next turn interrupted", async () => {
		const results = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("flood"));
				// Claude has sent its result, but the session is still delivering the turn's events.
				yield* Effect.sleep("100 millis");
				yield* handle.interrupt;
				const first = yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("hi again"));
				const second = yield* takeUntil(handle, "turn.completed");
				return [...first, ...second].flatMap((event) => (event.type === "turn.completed" ? [event.result] : []));
			}),
		);
		expect(results).toEqual([{ status: "completed" }, { status: "completed" }]);
	});

	test("an aborted permission request resolves as cancelled, so the session stops awaiting it", async () => {
		const permissions: Array<PermissionResult> = [];
		const [events, error] = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("abort"));
					const events = yield* takeUntil(handle, "turn.completed");
					return [events, yield* Effect.flip(handle.respondToApproval("toolu_2", "allowOnce"))] as const;
				}),
			{ permissions },
		);
		expect(events.filter((event) => event.type.startsWith("approval."))).toEqual([
			expect.objectContaining({ type: "approval.requested", requestId: "toolu_2" }),
			{ type: "approval.resolved", requestId: "toolu_2", outcome: "cancelled" },
		]);
		expect(error._tag).toBe("ApprovalNotFoundError");
		expect(permissions).toMatchObject([{ behavior: "deny" }]);
	});

	test("API key mode hands claude the whole environment with its own key in place of any other", async () => {
		const printed = await runSession(
			() =>
				Effect.promise(async () => {
					const spawnClaude = startedWith.at(-1)?.spawnClaudeCodeProcess;
					if (spawnClaude === undefined) return "no spawn hook";
					const child = spawnClaude({
						command: "sh",
						args: ["-c", 'printf "%s|%s|%s" "$ANTHROPIC_API_KEY" "$ANTHROPIC_AUTH_TOKEN" "$SSH_AUTH_SOCK"'],
						cwd: "/",
						env: {
							PATH: "/bin:/usr/bin",
							ANTHROPIC_API_KEY: "sk-shell",
							ANTHROPIC_AUTH_TOKEN: "tok",
							SSH_AUTH_SOCK: "/tmp/agent",
						},
						signal: new AbortController().signal,
					});
					let text = "";
					for await (const chunk of child.stdout) text += String(chunk);
					return text;
				}),
			{ input: { ...newSession, auth: { mode: "apiKey", apiKey: Redacted.make("sk-test") } } },
		);
		expect(printed).toBe("sk-test||/tmp/agent");
		// Left unset, the SDK passes claude the daemon's whole environment.
		expect(startedWith.at(-1)?.env).toBeUndefined();
	});

	test.each(["bad key", "revoked"])("a refused credential (%s) ends the session with an auth error", async (text) => {
		const error = await runSession((handle) =>
			handle.sendMessage(userMessage(text)).pipe(Effect.andThen(Effect.flip(Stream.runDrain(handle.events)))),
		);
		expect(error).toMatchObject({
			_tag: "AgentAuthError",
			agent: "claude",
			message:
				"Claude Code refused its credential. Update the API key or sign in again in Settings, then send your message again.",
		});
	});

	test("resumes an existing session", async () => {
		const id = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("hi"));
					return yield* handle.nativeSessionId;
				}),
			{ input: { ...newSession, resumeId: "claude-old" } },
		);
		expect(id).toBe("claude-old");
	});

	test("reports the new session /clear starts, so a restart resumes it rather than the cleared one", async () => {
		const [events, id] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("hi"));
				yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("/clear"));
				return [yield* takeUntil(handle, "turn.completed"), yield* handle.nativeSessionId] as const;
			}),
		);
		expect(events).toContainEqual({ type: "session.started", nativeSessionId: "claude-cleared-2" });
		expect(id).toBe("claude-cleared-2");
	});

	test("a resume of a session claude no longer has goes on in a new session with a notice", async () => {
		const [id, events] = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("hi"));
					const id = yield* handle.nativeSessionId;
					return [id, yield* takeUntil(handle, "turn.completed")] as const;
				}),
			{ input: { ...newSession, resumeId: "claude-gone" } },
		);
		expect(id).toBe("claude-new");
		expect(startedWith.at(-1)?.resume).toBeUndefined();
		expect(events.find((event) => event.type === "error")).toMatchObject({ willRetry: false });
		expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test("the new session that replaces a lost one starts on the chat's current settings, not its first ones", async () => {
		await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.updateSettings({ model: "claude-haiku-5-5", effort: "low", mode: "ask" });
					yield* handle.sendMessage(userMessage("hi"));
					yield* takeUntil(handle, "turn.completed");
				}),
			{ input: { ...newSession, mode: "fullAccess", trustProjectSettings: true, resumeId: "claude-gone-later" } },
		);
		expect(startedWith.at(-1)).toMatchObject({ model: "claude-haiku-5-5", effort: "low", permissionMode: "default" });
		expect(startedWith.at(-1)?.resume).toBeUndefined();
	});

	test("Stop while a steer waits in claude's queue also stops the turn claude would run it as", async () => {
		const [results, next] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("steer, then stop"));
				yield* takeUntil(handle, "message.completed");
				yield* handle.sendMessage(userMessage("also say DONE"), { steer: true });
				yield* handle.interrupt;
				const events = yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("hi"));
				return [
					events.filter((event) => event.type === "turn.completed"),
					(yield* takeUntil(handle, "turn.completed")).at(-1),
				] as const;
			}),
		);
		expect(results).toEqual([{ type: "turn.completed", turnId: "result-s2", result: { status: "interrupted" } }]);
		expect(next).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
		// The second Stop waits for the steer's turn to run, since one sent before reaches no turn.
		expect(stopsBeforeSteerTurn.splice(0)).toEqual([1, 2]);
	});

	test("Stop sends no second Stop when claude's receipt does not list the steer as still queued", async () => {
		await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("steer, then stop unlisted"));
				yield* takeUntil(handle, "message.completed");
				yield* handle.sendMessage(userMessage("also say DONE"), { steer: true });
				yield* handle.interrupt;
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(stopsBeforeSteerTurn.splice(0)).toEqual([1, 1]);
	});

	test("a steer that claude takes into the running turn ends with that turn's only result", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("steer mid-tool"));
				yield* takeUntil(handle, "message.completed");
				yield* handle.sendMessage(userMessage("also say DONE"), { steer: true });
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", turnId: "result-s1" });
	});

	test("a steer that claude runs as its own turn ends with the turn it was sent into", async () => {
		const [steered, events, next] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("steer me"));
				yield* takeUntil(handle, "message.completed");
				const steered = yield* handle.sendMessage(userMessage("also say DONE"), { steer: true });
				const events = yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("hi"));
				return [steered, events, yield* takeUntil(handle, "turn.completed")] as const;
			}),
		);
		expect(steered).toBe("steered");
		expect(events.filter((event) => event.type === "message.completed").map((event) => event.text)).toEqual([
			"1, 2, 3, DONE",
		]);
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", turnId: "result-s2" });
		// The next message's turn ends with its own result, not the steer's.
		expect(next.filter((event) => event.type === "message.completed").map((event) => event.text)).toEqual(["Hi"]);
	});

	test("loads only user settings and the default mode for an untrusted project", async () => {
		await runSession(() => Effect.void);
		expect(startedWith.at(-1)?.settingSources).toEqual(["user"]);
		expect(startedWith.at(-1)?.permissionMode).toBe("default");
		expect(startedWith.at(-1)?.allowDangerouslySkipPermissions).toBe(false);
	});

	test("loads project settings only when the project is trusted", async () => {
		await runSession(() => Effect.void, {
			input: { ...newSession, trustProjectSettings: true },
		});
		expect(startedWith.at(-1)?.settingSources).toEqual(["user", "project", "local"]);
		expect(startedWith.at(-1)?.permissionMode).toBe("default");
		// So Full access can be picked later in the chat, or to build an approved plan.
		expect(startedWith.at(-1)?.allowDangerouslySkipPermissions).toBe(true);
	});

	test("runs the configured claude instead of the SDK's bundled one", async () => {
		await runSession(() => Effect.void);
		expect(startedWith.at(-1)?.pathToClaudeCodeExecutable).toBe(fakeClaude);
	});

	test("reports a missing claude as not installed", async () => {
		const error = await runWithClaude(
			Effect.gen(function* () {
				const claude = yield* ClaudeAdapter;
				return yield* claude.startSession(newSession);
			}).pipe(Effect.scoped, Effect.flip),
			[],
			"/nonexistent/claude",
		);
		expect(error._tag).toBe("AgentNotInstalledError");
	});
});

describe("sessionAllowRules", () => {
	test("keeps allow rules, forced to this session, and drops everything else", () => {
		const rules = sessionAllowRules([
			{ ...bashSuggestion, destination: "projectSettings" },
			{ type: "setMode", mode: "bypassPermissions", destination: "session" },
			{
				type: "addDirectories",
				directories: ["/"],
				destination: "session",
			},
			{
				type: "replaceRules",
				rules: [{ toolName: "Bash" }],
				behavior: "allow",
				destination: "session",
			},
			{
				type: "addRules",
				rules: [{ toolName: "Bash" }],
				behavior: "deny",
				destination: "session",
			},
		]);
		expect(rules).toEqual([{ ...bashSuggestion, destination: "session" }]);
	});

	test("passes the effort at start and changes model and effort for later turns", async () => {
		await runSession((handle) => handle.updateSettings({ model: "claude-haiku-5-5", effort: "low", mode: "plan" }), {
			input: { ...newSession, effort: "high" },
		});
		expect(startedWith.at(-1)?.effort).toBe("high");
		expect(settingsChanges.slice(-3)).toEqual([
			{ model: "claude-haiku-5-5" },
			{ effort: "low" },
			{ permissionMode: "plan" },
		]);
	});

	test("a settings change claude refuses part of leaves it on the settings it had", async () => {
		const error = await runSession((handle) =>
			Effect.flip(handle.updateSettings({ model: "claude-haiku-5-5", effort: "low", mode: "fullAccess" })),
		);
		expect(error._tag).toBe("AgentProcessError");
		expect(settingsChanges.slice(-4)).toEqual([
			{ model: "claude-haiku-5-5" },
			{ effort: "low" },
			{ model: newSession.model },
			{ effort: null },
		]);
	});

	test.each([
		["ask", "default"],
		["acceptEdits", "acceptEdits"],
		["plan", "plan"],
		["auto", "auto"],
		["fullAccess", "bypassPermissions"],
	] as const)("starts %s mode as Claude's %s permission mode", async (mode, permissionMode) => {
		await runSession(() => Effect.void, { input: { ...newSession, mode } });
		expect(startedWith.at(-1)?.permissionMode).toBe(permissionMode);
	});

	test("reports the mode Claude switches to by itself, as after an approved plan", async () => {
		const events = await runSession((handle) =>
			handle.sendMessage(userMessage("leave plan mode")).pipe(Effect.andThen(takeUntil(handle, "turn.completed"))),
		);
		expect(events).toContainEqual({ type: "mode.changed", mode: "ask" });
	});

	test("lists Claude's slash commands with their prefix, and no empty argument hint", async () => {
		expect(await runSession((handle) => handle.listCommands)).toEqual([
			{ name: "/review", description: "Review the branch", argumentHint: null },
			{ name: "/fix-issue", description: "Fix a GitHub issue", argumentHint: "<number>" },
		]);
	});

	test("a chat goes on when Claude never answers with its commands", async () => {
		const fake = makeFakeQuery([]);
		const silent = ClaudeQuery.of({
			start: (params) => ({ ...fake.start(params), supportedCommands: () => new Promise(() => {}) }),
		});
		const events = await Effect.gen(function* () {
			const claude = yield* ClaudeAdapter;
			const handle = yield* claude.startSession(newSession);
			expect(yield* Effect.flip(handle.listCommands)).toMatchObject({ _tag: "AgentProcessError" });
			yield* handle.sendMessage(userMessage("hello"));
			return yield* takeUntil(handle, "turn.completed");
		}).pipe(
			Effect.scoped,
			Effect.provide(
				ClaudeAdapter.layer.pipe(
					Layer.provide(Layer.succeed(ClaudeQuery, silent)),
					Layer.provide(testProcessRegistry),
					Layer.provide(BunServices.layer),
				),
			),
			Effect.provideService(ClaudeAdapterConfig, { executable: fakeClaude }),
			Effect.provideService(ClaudeRequestSettings, { timeout: Duration.millis(100) }),
			Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLAUDE_CONFIG_DIR: claudeConfigDir } }))),
			Effect.timeout("3 seconds"),
			Effect.runPromise,
		);
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test("sends images as image blocks before the text", async () => {
		await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage({
					id: "message-1",
					text: "what is this",
					images: [{ id: "image-1", mediaType: "image/png", base64: "aGk=", path: "/data/image-1" }],
				});
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(prompts.at(-1)?.message.content).toEqual([
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
			{ type: "text", text: "what is this" },
		]);
	});

	test("reports context usage at the end of a turn and plan limits as they arrive", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("usage"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.filter((event) => event.type === "usage.updated" || event.type === "rateLimit.updated")).toEqual([
			{
				type: "rateLimit.updated",
				window: "5 hours",
				status: "warning",
				usedPercent: 80,
				resetsAt: "2023-11-14T22:13:20.000Z",
			},
			{ type: "usage.updated", contextTokens: 1115, contextWindow: 200000 },
		]);
	});
});

test("Claude stderr stays out of daemon diagnostics even on a noisy failure", () => {
	// Capture the daemon side of stderr in a separate process, just as the desktop shell does.
	const result = Bun.spawnSync({
		cwd: import.meta.dir,
		cmd: [
			process.execPath,
			"-e",
			`
			import { spawnInProcessGroup } from "./spawnInProcessGroup.ts";
			process.stderr.write("daemon diagnostic");
			const child = spawnInProcessGroup({
				command: "/bin/sh", args: ["-c", "head -c 2097152 /dev/zero >&2; exit 17"],
				env: { PATH: "/bin:/usr/bin" }, signal: new AbortController().signal,
			});
			child.on("exit", (code) => process.exitCode = code);
			`,
		],
		timeout: 3000,
	});
	expect(result.exitCode).toBe(17);
	expect(result.stderr.length).toBe("daemon diagnostic".length);
	expect(result.stderr.toString()).toBe("daemon diagnostic");
});
