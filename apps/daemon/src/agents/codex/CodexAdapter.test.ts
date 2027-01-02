import type { AgentAuth, AgentSessionHandle, StartSessionInput } from "../AgentAdapter.ts";
import codexVersionFile from "./generated/CODEX_VERSION" with { type: "text" };
import { Duration, Effect, Fiber, Option, Redacted, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CodexAdapter, CodexAdapterConfig } from "./CodexAdapter.ts";
import { TurnWatchdogSettings } from "../makeAgentSession.ts";
import type { AgentEvent } from "@repo/contracts/AgentEvent";
import { CodexRequestSettings } from "./codexRpcClient.ts";
import { userMessage } from "../../testing/userMessage.ts";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { tmpdir } from "node:os";

const fakeCodex = `${import.meta.dir}/fixtures/fakeCodex.ts`;
const newSession: StartSessionInput = {
	cwd: import.meta.dir,
	model: "gpt-5",
	effort: null,
	mode: "auto",
	trustProjectSettings: false,
	auth: { mode: "subscription" },
};

const runWithCodex = <A, E>(program: Effect.Effect<A, E, CodexAdapter>, executable = fakeCodex) =>
	program.pipe(
		Effect.provide(CodexAdapter.layer),
		Effect.provide(BunServices.layer),
		Effect.provideService(CodexAdapterConfig, { executable }),
		Effect.runPromise,
	);

const runSession = <A, E>(program: (handle: AgentSessionHandle) => Effect.Effect<A, E>, input = newSession) =>
	runWithCodex(
		Effect.gen(function* () {
			const codex = yield* CodexAdapter;
			return yield* program(yield* codex.startSession(input));
		}).pipe(Effect.scoped),
	);

const subscription: AgentAuth = { mode: "subscription" };

const checkAuth = (auth: AgentAuth = subscription) =>
	Effect.gen(function* () {
		const codex = yield* CodexAdapter;
		return yield* codex.checkAuth(auth);
	});

const takeUntil = (handle: AgentSessionHandle, type: AgentEvent["type"]) =>
	handle.events.pipe(
		Stream.takeUntil((event) => event.type === type),
		Stream.runCollect,
	);

// Codex numbers its requests from 0 in every app-server, so Octopus prefixes them with the process.
const requestIdOf = (events: ReadonlyArray<AgentEvent>) => {
	const event = events.at(-1);
	return event !== undefined && "requestId" in event ? event.requestId : "";
};

describe("CodexAdapter", () => {
	test("a stalled version probe is reaped before login fails", async () => {
		const dir = mkdtempSync(`${tmpdir()}/codex-version-`);
		const executable = `${dir}/codex`;
		try {
			await Bun.write(executable, '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 60\n');
			chmodSync(executable, 0o700);
			const error = await runWithCodex(
				Effect.flatMap(CodexAdapter, (codex) => codex.startLogin).pipe(
					Effect.provideService(CodexRequestSettings, { timeout: Duration.millis(250) }),
					Effect.timeout("3 seconds"),
					Effect.flip,
				),
				executable,
			);
			const pid = Number(await Bun.file(`${executable}.pid`).text());
			expect(pid).toBeGreaterThan(1);
			expect(() => process.kill(pid, 0)).toThrow();
			expect(error).toMatchObject({ _tag: "AgentProcessError", cause: { _tag: "TimeoutError" } });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("only leads advertise and answer dynamic task tools", async () => {
		const run = (input: StartSessionInput) =>
			runSession(
				(handle) =>
					Effect.gen(function* () {
						yield* handle.sendMessage(userMessage("task tools"));
						const events = yield* takeUntil(handle, "turn.completed");
						return JSON.parse(events.find((e) => e.type === "message.completed")?.text ?? "null");
					}),
				input,
			);
		expect(await run(newSession)).toEqual({
			result: { success: false, contentItems: [{ type: "inputText", text: "Tool unavailable." }] },
		});
		const lead = await run({ ...newSession, taskInvoke: (name) => Effect.succeed(`${name} reply`) });
		expect(lead.dynamicTools).toContainEqual(
			expect.objectContaining({ type: "function", name: "provider_capabilities" }),
		);
		expect(lead.dynamicTools).toContainEqual(expect.objectContaining({ type: "function", name: "task_list" }));
		expect(lead.result).toEqual({ success: true, contentItems: [{ type: "inputText", text: "task_list reply" }] });
	});
	test("reports the login from account/read", async () => {
		const status = await runWithCodex(checkAuth());
		expect(status).toEqual({ status: "loggedIn", account: "dev@example.com" });
	});

	test("starts the ChatGPT sign-in and returns its URL", async () => {
		const url = await runWithCodex(Effect.flatMap(CodexAdapter, (codex) => codex.startLogin));
		expect(url).toBe("https://auth.example/login");
	});

	test.each([
		["fakeCodex.ts", { success: true, error: null }],
		["failedLoginCodex.ts", { success: false, error: "The sign-in was cancelled." }],
		["abandonedLoginCodex.ts", { success: false, error: "The sign-in did not finish." }],
	])("reports how the ChatGPT sign-in through %s ended", async (fixture, expected) => {
		const result = await runWithCodex(
			Effect.gen(function* () {
				const codex = yield* CodexAdapter;
				const results = yield* codex.loginResults.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
				yield* Effect.yieldNow;
				yield* codex.startLogin;
				return yield* Fiber.join(results);
			}),
			`${import.meta.dir}/fixtures/${fixture}`,
		);
		expect(result).toEqual([expected]);
	});

	test("lists models from every model/list page", async () => {
		const models = await runWithCodex(Effect.flatMap(CodexAdapter, (codex) => codex.listModels(subscription)));
		expect(models).toEqual({
			models: [
				{
					id: "gpt-first",
					label: "GPT First",
					description: "A test model",
					efforts: ["low", "high"],
					defaultEffort: "low",
					contextWindow: null,
					supportsImages: true,
				},
				{
					id: "gpt-later",
					label: "GPT Later",
					description: "A test model",
					efforts: ["low", "high"],
					defaultEffort: "low",
					contextWindow: null,
					supportsImages: false,
				},
			],
			defaultModel: "gpt-first",
		});
	});

	test("streams a turn with deltas", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("hi"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.filter((event) => event.type === "user.message")).toEqual([
			{ type: "user.message", itemId: "message-hi", text: "hi", attachments: [] },
		]);
		// The thread starts alongside the first message, so their events may come in either order.
		expect(events.filter((event) => event.type !== "user.message")).toEqual([
			{ type: "session.started", nativeSessionId: "thread-new" },
			{ type: "message.delta", itemId: "msg-1", text: "Hel" },
			{ type: "message.delta", itemId: "msg-1", text: "lo" },
			{ type: "message.completed", itemId: "msg-1", text: "Hello" },
			{
				type: "turn.completed",
				turnId: "turn-1",
				result: { status: "completed" },
			},
		]);
	});

	test("streams the reasoning summary, one paragraph per part", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("think"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.filter((event) => event.type.startsWith("reasoning.") || event.type.startsWith("message."))).toEqual([
			{ type: "reasoning.delta", itemId: "rs-1", text: "Read the " },
			{ type: "reasoning.delta", itemId: "rs-1", text: "tests" },
			{ type: "reasoning.delta", itemId: "rs-1", text: "\n\n" },
			{ type: "reasoning.delta", itemId: "rs-1", text: "Then run them" },
			{ type: "reasoning.completed", itemId: "rs-1", text: "Read the tests\n\nThen run them" },
			{ type: "message.completed", itemId: "msg-1", text: "Done" },
		]);
	});

	test("a command that keeps streaming output outlives the idle timeout", async () => {
		const events = await runWithCodex(
			Effect.gen(function* () {
				const handle = yield* Effect.flatMap(CodexAdapter, (codex) => codex.startSession(newSession));
				yield* handle.sendMessage(userMessage("long command"));
				return yield* takeUntil(handle, "turn.completed");
			}).pipe(
				Effect.scoped,
				Effect.provideService(TurnWatchdogSettings, {
					idleTimeout: Duration.millis(250),
					interruptGrace: Duration.millis(100),
				}),
			),
		);
		expect(events.at(-1)).toEqual({ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } });
		expect(events.filter((event) => event.type === "tool.delta")).toEqual(
			Array.from({ length: 4 }, () => ({ type: "tool.delta", itemId: "cmd-1", text: "." })),
		);
	});

	test("skips messages it cannot read, answers such a request with an error, and keeps the session", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("garbled"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.filter((event) => event.type === "error")).toHaveLength(2);
		expect(events.find((event) => event.type === "message.completed")).toMatchObject({ text: "error -32602" });
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test.each([
		["a status this version does not know", "new status", "paused"],
		["inProgress, which cannot end a turn", "new status, in progress", "inProgress"],
	])("a turn that ends with %s ends as failed", async (_kind, text, status) => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage(text));
				return yield* takeUntil(handle, "turn.completed");
			}).pipe(Effect.timeout("3 seconds")),
		);
		expect(events.at(-1)).toEqual({
			type: "turn.completed",
			turnId: "turn-1",
			result: { status: "failed", message: `Codex ended the turn with an unexpected status: ${status}.` },
		});
	});

	test("a reply whose text moved into content parts still completes the message", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("new reply"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.find((event) => event.type === "message.completed")).toEqual({
			type: "message.completed",
			itemId: "msg-1",
			text: "Hello",
		});
	});

	test("a reply with no text Octopus can find shows an error instead of vanishing", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("new reply, unreadable"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.find((event) => event.type === "error")).toMatchObject({ willRetry: false });
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	describe("with an OPENAI_API_KEY in the daemon's own environment", () => {
		beforeAll(() => {
			process.env.OPENAI_API_KEY = "sk-daemon";
		});
		afterAll(() => {
			delete process.env.OPENAI_API_KEY;
		});

		const keyCodexSees = (auth: StartSessionInput["auth"]) =>
			runSession(
				(handle) =>
					Effect.gen(function* () {
						yield* handle.sendMessage(userMessage("api key"));
						return (yield* takeUntil(handle, "turn.completed")).find((event) => event.type === "message.completed");
					}),
				{ ...newSession, auth },
			);

		test("a subscription session gets no API key, so Codex bills the ChatGPT plan", async () => {
			expect(await keyCodexSees({ mode: "subscription" })).toMatchObject({ text: "null" });
		});

		test("an API key session gets the user's key", async () => {
			expect(await keyCodexSees({ mode: "apiKey", apiKey: Redacted.make("sk-user") })).toMatchObject({
				text: JSON.stringify("sk-user"),
			});
		});

		test("the sign-in check in API key mode reads the user's key", async () => {
			expect(await runWithCodex(checkAuth({ mode: "apiKey", apiKey: Redacted.make("sk-user") }))).toEqual({
				status: "loggedIn",
				account: "apiKey",
			});
		});

		test("the sign-in check reads the ChatGPT sign-in, not the daemon's key", async () => {
			expect(await runWithCodex(checkAuth())).toEqual({ status: "loggedIn", account: "dev@example.com" });
		});
	});

	test("stops paging models when Codex repeats a cursor", async () => {
		const { models } = await runWithCodex(
			Effect.flatMap(CodexAdapter, (codex) => codex.listModels(subscription)),
			`${import.meta.dir}/fixtures/loopingModelsCodex.ts`,
		);
		expect(models.map((model) => model.id)).toEqual(["gpt-first", "gpt-later"]);
	});

	test("a call after the app-server exited fails at once instead of waiting for its deadline", async () => {
		const error = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("quit now"));
				yield* Effect.ignore(Stream.runDrain(handle.events));
				return yield* Effect.flip(handle.listCommands);
			}).pipe(Effect.timeout("2 seconds")),
		);
		expect(error).toMatchObject({ _tag: "AgentProcessError", message: "Codex app-server exited." });
	});

	test("a failed write to Codex ends the session at once instead of waiting for deadlines", async () => {
		const [request, session] = await runWithCodex(
			Effect.gen(function* () {
				const handle = yield* Effect.flatMap(CodexAdapter, (codex) => codex.startSession(newSession));
				yield* handle.sendMessage(userMessage("close stdin"));
				yield* Effect.sleep("200 millis");
				const request = yield* Effect.flip(handle.listCommands);
				return [request, yield* Effect.flip(Stream.runDrain(handle.events))] as const;
			}).pipe(
				Effect.scoped,
				Effect.provideService(CodexRequestSettings, { timeout: Duration.seconds(10) }),
				Effect.timeout("3 seconds"),
			),
		);
		const failed = {
			_tag: "AgentProcessError",
			message: "Octopus could not write to Codex, so the chat stopped. Start it again.",
		};
		expect(request).toMatchObject(failed);
		expect(session).toMatchObject(failed);
	});

	test("runs a skill named with punctuation after it", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("show the images, then run $tester."));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.find((event) => event.type === "message.completed")).toMatchObject({
			text: JSON.stringify([{ type: "skill", name: "tester", path: "/skills/tester/SKILL.md" }]),
		});
	});

	test("a resume of a thread Codex no longer has goes on in a new thread with a notice", async () => {
		const [id, events] = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("hi"));
					const id = yield* handle.nativeSessionId;
					return [id, yield* takeUntil(handle, "turn.completed")] as const;
				}),
			{ ...newSession, resumeId: "thread-gone" },
		);
		expect(id).toBe("thread-new");
		expect(events).toContainEqual({ type: "session.started", nativeSessionId: "thread-new" });
		expect(events.find((event) => event.type === "error")).toMatchObject({ willRetry: false });
		expect(events.at(-1)).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test("streams MCP progress and retains only text from the result", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("mcp progress"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events).toContainEqual({ type: "tool.delta", itemId: "tool-1", text: "Searching\n" });
		expect(events.find((event) => event.type === "tool.completed")).toMatchObject({ output: "Found" });
	});

	test("cuts huge diffs, each and per event, with a marker", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("big diff"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		const tool = events.find((event) => event.type === "tool.completed");
		const diffs =
			tool?.type === "tool.completed" && tool.tool.kind === "fileChange"
				? tool.tool.changes.map((change) => change.diff)
				: [];
		expect(diffs.map((diff) => diff.replace(/^\++/, "").length > 0)).toEqual([true, true, true, true, true]);
		expect(diffs.reduce((total, diff) => total + diff.length, 0)).toBeLessThan(201_000);
		expect(diffs[0]).toEndWith("(diff cut, 100000 more characters)");
	});

	test("round-trips a command approval", async () => {
		const [requested, rest] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("approve this"));
				const before = yield* takeUntil(handle, "approval.requested");
				yield* handle.respondToApproval(requestIdOf(before), "allowOnce");
				return [before.at(-1), yield* takeUntil(handle, "turn.completed")];
			}),
		);
		expect(requested).toEqual({
			type: "approval.requested",
			requestId: expect.stringMatching(/:100$/),
			itemId: "cmd-1",
			kind: "command",
			summary: "bun test",
			reason: "Run the tests",
			choices: ["allowOnce", "allowForSession", "deny"],
		});
		expect(rest).toEqual([
			{ type: "approval.resolved", requestId: expect.stringMatching(/:100$/), outcome: "allowOnce" },
			{
				type: "tool.completed",
				itemId: "cmd-1",
				tool: { kind: "command", command: "bun test", cwd: "/repo" },
				status: "completed",
				output: "3 pass",
			},
			{
				type: "turn.completed",
				turnId: "turn-1",
				result: { status: "completed" },
			},
		]);
	});

	test.each([
		["outside the workspace", "grant", "/etc"],
		["inside the workspace, which a symlink can lead out of", "grant inside", `${import.meta.dir}/fixtures`],
	])("a file change asking for a root %s never offers Allow for session", async (_kind, text, root) => {
		const requested = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage(text));
				return (yield* takeUntil(handle, "approval.requested")).at(-1);
			}),
		);
		expect(requested).toMatchObject({
			kind: "fileChange",
			summary: `Allow writes under ${root}`,
			choices: ["allowOnce", "deny"],
		});
	});

	test.each([
		[
			"more access, network host",
			"bun install (also asks for network access to registry.npmjs.org over https)",
			["allowOnce", "deny"],
		],
		["more access", "bun install (also asks for network access, write access to /etc)", ["allowOnce", "deny"]],
		["more access, nothing", "bun install", ["allowOnce", "allowForSession", "deny"]],
	])(
		"a command approval asking for %s shows it and never widens access for the session",
		async (text, summary, choices) => {
			const requested = await runSession((handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage(text));
					return (yield* takeUntil(handle, "approval.requested")).at(-1);
				}),
			);
			expect(requested).toMatchObject({ kind: "command", summary, choices });
		},
	);

	test("a resumed chat's approvals never reuse the ids of an earlier app-server", async () => {
		const askOnce = (input: StartSessionInput) =>
			runSession(
				(handle) =>
					Effect.gen(function* () {
						yield* handle.sendMessage(userMessage("approve this"));
						return requestIdOf(yield* takeUntil(handle, "approval.requested"));
					}),
				input,
			);
		const first = await askOnce(newSession);
		const second = await askOnce({ ...newSession, resumeId: "thread-new" });
		expect(second).not.toBe(first);
	});

	test("interrupt cancels a pending approval, then interrupts the turn", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("approve this"));
				yield* takeUntil(handle, "approval.requested");
				yield* handle.interrupt;
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events).toEqual([
			{ type: "approval.resolved", requestId: expect.stringMatching(/:100$/), outcome: "cancelled" },
			{
				type: "turn.completed",
				turnId: "turn-1",
				result: { status: "interrupted" },
			},
		]);
	});

	test.each([
		["approval", "withdraw", { type: "approval.resolved", requestId: "", outcome: "cancelled" }],
		["question", "withdraw question", { type: "question.resolved", requestId: "", outcome: { type: "cancelled" } }],
	] satisfies ReadonlyArray<[string, string, AgentEvent]>)(
		"a %s Codex withdraws is resolved as cancelled and never answered",
		async (_kind, text, resolved) => {
			const events = await runSession((handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage(text));
					return yield* takeUntil(handle, "turn.completed");
				}),
			);
			expect(events.find((event) => event.type === resolved.type)).toEqual({
				...resolved,
				requestId: expect.stringMatching(/:500$/),
			});
			expect(events.find((event) => event.type === "message.completed")).toMatchObject({ text: "answered false" });
		},
	);

	test("an interrupt sent before Codex names the turn stops it once the name arrives", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("slow"));
				yield* Effect.sleep("50 millis");
				yield* handle.interrupt;
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.at(-1)).toEqual({ type: "turn.completed", turnId: "turn-1", result: { status: "interrupted" } });
	});

	test("a stop sent while turn/start is on its way interrupts the turn exactly once", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("slow"));
				yield* Effect.sleep("50 millis");
				yield* handle.interrupt;
				yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("interrupts"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.find((event) => event.type === "message.completed")).toMatchObject({ text: "interrupts 1" });
	});

	test("a steer sent before Codex names the turn waits for its own turn", async () => {
		const [sent, events] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("slow"));
				yield* Effect.sleep("50 millis");
				const sent = yield* handle.sendMessage(userMessage("hi"), { steer: true });
				yield* takeUntil(handle, "turn.completed");
				return [sent, yield* takeUntil(handle, "turn.completed")] as const;
			}),
		);
		expect(sent).toBe("queued");
		expect(events.at(-1)).toEqual({ type: "turn.completed", turnId: "turn-2", result: { status: "completed" } });
	});

	test.each([
		["ended", "ends quietly"],
		["moved on", "moves on"],
	])("a steer Codex refuses because its turn %s waits for its own turn", async (_kind, text) => {
		const [sent, events] = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage(text));
				yield* Effect.sleep("100 millis");
				const sent = yield* handle.sendMessage(userMessage("hi"), { steer: true });
				yield* takeUntil(handle, "turn.completed");
				return [sent, yield* takeUntil(handle, "turn.completed")] as const;
			}),
		);
		expect(sent).toBe("queued");
		expect(events.at(-1)).toEqual({ type: "turn.completed", turnId: "turn-2", result: { status: "completed" } });
	});

	test("a steer Codex refuses for another reason fails visibly, even once the turn has ended", async () => {
		const error = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("refuses steer"));
				yield* Effect.sleep("100 millis");
				return yield* Effect.flip(handle.sendMessage(userMessage("hi"), { steer: true }));
			}),
		);
		expect(error).toMatchObject({
			_tag: "AgentProtocolError",
			message: "Codex rejected a request: cannot steer a review turn",
		});
	});

	test("a turn that finishes before Codex answers turn/start leaves no stale turn behind", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("early"));
				yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("slow"));
				yield* Effect.sleep("50 millis");
				yield* handle.interrupt;
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.at(-1)).toEqual({ type: "turn.completed", turnId: "turn-2", result: { status: "interrupted" } });
	});

	test("a turn/start Codex never answers fails that turn and keeps the session", async () => {
		const [first, second] = await runWithCodex(
			Effect.gen(function* () {
				const handle = yield* Effect.flatMap(CodexAdapter, (codex) => codex.startSession(newSession));
				yield* handle.sendMessage(userMessage("hang"));
				const first = yield* takeUntil(handle, "turn.completed");
				yield* handle.sendMessage(userMessage("hi"));
				const second = yield* takeUntil(handle, "turn.completed");
				return [first.at(-1), second.at(-1)];
			}).pipe(Effect.scoped, Effect.provideService(CodexRequestSettings, { timeout: Duration.millis(300) })),
		);
		expect(first).toEqual({
			type: "turn.completed",
			turnId: expect.stringMatching(/^octopus-/),
			result: {
				status: "failed",
				message: "Codex did not answer turn/start in time. Try again, and stop the chat if it keeps happening.",
			},
		});
		expect(second).toMatchObject({ type: "turn.completed", result: { status: "completed" } });
	});

	test.each(["unauthorized", "stream 401", "log in"])(
		"a refused credential (%s) ends the session with an auth error",
		async (text) => {
			const error = await runSession((handle) =>
				handle.sendMessage(userMessage(text)).pipe(Effect.andThen(Effect.flip(Stream.runDrain(handle.events)))),
			);
			expect(error).toMatchObject({ _tag: "AgentAuthError", agent: "codex" });
		},
	);

	test("a turn that fails for another reason keeps the session", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("overloaded"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.at(-1)).toMatchObject({ result: { status: "failed", message: "Codex is overloaded" } });
		expect(events.at(-1)).not.toHaveProperty("result.limit");
	});

	test("a used up plan marks the failed turn with its reset, and a spent API quota does not", async () => {
		const resultWith = (auth: AgentAuth) =>
			runSession(
				(handle) =>
					Effect.gen(function* () {
						yield* handle.sendMessage(userMessage("usage limit"));
						return (yield* takeUntil(handle, "turn.completed")).at(-1);
					}),
				{ ...newSession, auth },
			);
		const failed = { status: "failed", message: "You've hit your usage limit." };
		expect(await resultWith(subscription)).toMatchObject({
			result: { ...failed, limit: { resetsAt: "2100-01-01T00:00:00.000Z" } },
		});
		expect(await resultWith({ mode: "apiKey", apiKey: Redacted.make("sk-user") })).toHaveProperty("result", failed);
	});

	test("a control request Codex never answers fails at its deadline", async () => {
		const error = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("approve this"));
				yield* takeUntil(handle, "approval.requested");
				// The fake app-server never answers turn/steer.
				return yield* Effect.flip(
					handle
						.sendMessage(userMessage("steer"), { steer: true })
						.pipe(Effect.provideService(CodexRequestSettings, { timeout: Duration.millis(100) })),
				);
			}),
		);
		expect(error).toMatchObject({
			_tag: "AgentProcessError",
			message: "Codex did not answer turn/steer in time. Try again, and stop the chat if it keeps happening.",
		});
	});

	// Codex trusts a folder for good once a workspace-write thread starts in it, then loads its .codex config.
	test.each([
		["starts", false, undefined, { projects: { [import.meta.dir]: { trust_level: "untrusted" } } }],
		["resumes", false, "thread-old", { projects: { [import.meta.dir]: { trust_level: "untrusted" } } }],
		["starts", true, undefined, null],
	] as const)("%s a thread with trustProjectSettings %p", async (_, trustProjectSettings, resumeId, expected) => {
		const reply = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("thread config"));
					const events = yield* takeUntil(handle, "turn.completed");
					return events.find((event) => event.type === "message.completed");
				}),
			{ ...newSession, trustProjectSettings, ...(resumeId === undefined ? {} : { resumeId }) },
		);
		expect(reply).toMatchObject({ text: JSON.stringify(expected) });
	});

	test("a thread whose folder has a trailing slash is still marked untrusted", async () => {
		const reply = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.sendMessage(userMessage("thread config"));
					const events = yield* takeUntil(handle, "turn.completed");
					return events.find((event) => event.type === "message.completed");
				}),
			{ ...newSession, cwd: `${import.meta.dir}/` },
		);
		expect(reply).toMatchObject({
			text: JSON.stringify({ projects: { [import.meta.dir]: { trust_level: "untrusted" } } }),
		});
	});

	test("resumes an existing thread", async () => {
		const id = await runSession((handle) => handle.nativeSessionId, {
			...newSession,
			resumeId: "thread-old",
		});
		expect(id).toBe("thread-old");
	});

	test("asks request_user_input questions, and stores no answer to a secret one", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("ask me"));
				const asked = yield* takeUntil(handle, "question.asked");
				yield* handle.answerQuestion(requestIdOf(asked), { db: ["Postgres"], token: ["s3cret"] });
				return [...asked, ...(yield* takeUntil(handle, "turn.completed"))];
			}),
		);
		expect(events.find((event) => event.type === "question.asked")).toEqual({
			type: "question.asked",
			requestId: expect.stringMatching(/:300$/),
			itemId: "input-1",
			questions: [
				{
					id: "db",
					header: "Database",
					question: "Which database?",
					options: [{ label: "SQLite", description: "Local file" }],
					multiSelect: false,
					allowsOther: true,
					secret: false,
				},
				{
					id: "token",
					header: "Token",
					question: "Paste the token",
					options: [],
					multiSelect: false,
					allowsOther: true,
					secret: true,
				},
			],
		});
		expect(events.find((event) => event.type === "question.resolved")).toEqual({
			type: "question.resolved",
			requestId: expect.stringMatching(/:300$/),
			outcome: { type: "answered", answers: { db: ["Postgres"] } },
		});
		expect(events.find((event) => event.type === "message.completed")).toMatchObject({
			text: JSON.stringify({ answers: { db: { answers: ["Postgres"] }, token: { answers: ["s3cret"] } } }),
		});
	});

	test("declines unsupported server requests with method not found", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("elicit"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		const agentEvents = events.filter((event) => event.type !== "user.message");
		expect(agentEvents.map((event) => event.type)).toEqual([
			"session.started",
			"error",
			"message.completed",
			"turn.completed",
		]);
		expect(agentEvents[2]).toMatchObject({ text: "error -32601" });
	});

	test("fails when the installed version is older than the generated types", async () => {
		const error = await runWithCodex(Effect.flip(checkAuth()), `${import.meta.dir}/fixtures/outdatedCodex.ts`);
		expect(error).toMatchObject({
			_tag: "CodexVersionMismatchError",
			actual: "0.0.1",
		});
		const pinned = codexVersionFile.trim();
		expect(error.message).toBe(
			`Octopus needs Codex ${pinned} or newer, but the installed codex is 0.0.1. Update Codex to use it with Octopus.`,
		);
	});

	test("accepts a version newer than the generated types", async () => {
		const status = await runWithCodex(checkAuth(), `${import.meta.dir}/fixtures/newerCodex.ts`);
		expect(status).toEqual({ status: "loggedIn", account: "dev@example.com" });
	});

	test("reports a missing executable as not installed", async () => {
		const error = await runWithCodex(Effect.flip(checkAuth()), "/nonexistent/codex");
		expect(error._tag).toBe("AgentNotInstalledError");
		expect(error.message).toBe(
			"Octopus could not find /nonexistent/codex. Install it, or add its folder to the PATH your login shell sets.",
		);
	});

	test("sends the current model and effort with every turn", async () => {
		const texts = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("settings"));
				const first = yield* takeUntil(handle, "turn.completed");
				yield* handle.updateSettings({ model: "gpt-later", effort: "high", mode: "auto" });
				yield* handle.sendMessage(userMessage("settings"));
				const second = yield* takeUntil(handle, "turn.completed");
				return [...first, ...second].flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
			}),
		);
		expect(texts).toEqual(["gpt-5/null", "gpt-later/high"]);
	});

	test.each([
		["readOnly", "on-request", "readOnly"],
		["ask", "untrusted", "workspaceWrite"],
		["auto", "on-request", "workspaceWrite"],
		["fullAccess", "never", "dangerFullAccess"],
	] as const)("a turn in %s mode asks %s in a %s sandbox", async (mode, approvalPolicy, sandbox) => {
		const reply = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.updateSettings({ model: "gpt-5", effort: null, mode });
				yield* handle.sendMessage(userMessage("policy"));
				const events = yield* takeUntil(handle, "turn.completed");
				return events.find((event) => event.type === "message.completed");
			}),
		);
		expect(reply).toMatchObject({ text: JSON.stringify([approvalPolicy, sandbox]) });
	});

	test("a turn in plan mode asks for Codex's plan collaboration mode and offers its plan once the turn ends", async () => {
		const result = await runSession(
			(handle) =>
				Effect.gen(function* () {
					yield* handle.updateSettings({ model: "gpt-5", effort: "high", mode: "plan" });
					yield* handle.sendMessage(userMessage("plan the work"));
					const events = yield* takeUntil(handle, "plan.proposed");
					const next = yield* handle.respondToPlan("plan-1", { type: "approve", mode: "auto" });
					return { events, next };
				}),
			{ ...newSession, trustProjectSettings: true },
		);
		const sent = result.events.find((event) => event.type === "message.completed");
		expect(sent?.type === "message.completed" ? JSON.parse(sent.text) : null).toEqual({
			experimentalApi: true,
			collaborationMode: {
				mode: "plan",
				settings: { model: "gpt-5", reasoning_effort: "high", developer_instructions: null },
			},
		});
		expect(result.events.slice(-2)).toEqual([
			{ type: "turn.completed", turnId: "turn-1", result: { status: "completed" } },
			{
				type: "plan.proposed",
				requestId: "plan-1",
				itemId: "plan-1",
				text: "1. Add tests\n2. Fix the bug",
				choices: ["auto", "ask", "fullAccess"],
			},
		]);
		// Codex waits for the next message, so approving returns the one its own CLI sends.
		expect(result.next).toEqual(Option.some("Implement the plan."));
	});

	test("leaves plan mode explicitly, sends feedback as the next plan message, and offers no plan from a failed turn", async () => {
		const result = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("plan the work"));
				const outside = (yield* takeUntil(handle, "turn.completed")).find(
					(event) => event.type === "message.completed",
				);
				yield* handle.updateSettings({ model: "gpt-5", effort: null, mode: "plan" });
				yield* handle.sendMessage(userMessage("plan the work"));
				const proposed = (yield* takeUntil(handle, "plan.proposed")).at(-1);
				const feedback = yield* handle.respondToPlan("plan-2", { type: "revise", feedback: "Use a queue." });
				yield* handle.sendMessage(userMessage("plan the work, but it fails"));
				const failed = yield* takeUntil(handle, "turn.completed");
				return { outside, proposed, feedback, failed };
			}),
		);
		expect(
			result.outside?.type === "message.completed" ? JSON.parse(result.outside.text).collaborationMode.mode : null,
		).toBe("default");
		expect(result.proposed).toMatchObject({ type: "plan.proposed", choices: ["auto", "ask"] });
		expect(result.feedback).toEqual(Option.some("Use a queue."));
		expect(result.failed.some((event) => event.type === "plan.proposed")).toBe(false);
	});

	test("passes images as local files", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage({
					id: "message-1",
					text: "images",
					images: [{ id: "image-1", mediaType: "image/png", base64: "aGk=", path: "/data/image-1" }],
				});
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		const reply = events.find((event) => event.type === "message.completed");
		expect(reply).toMatchObject({ text: JSON.stringify([{ type: "localImage", path: "/data/image-1" }]) });
	});

	test("lists enabled skills as $ commands", async () => {
		expect(await runSession((handle) => handle.listCommands)).toEqual([
			{ name: "$tester", description: "Runs the tests", argumentHint: null },
		]);
	});

	test("sends a skill the message names as a skill input, and ignores unknown or disabled ones", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("images: $tester then $off and $nope"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		const reply = events.find((event) => event.type === "message.completed");
		expect(reply).toMatchObject({
			text: JSON.stringify([{ type: "skill", name: "tester", path: "/skills/tester/SKILL.md" }]),
		});
	});

	test("reports context usage and plan limits with readable windows", async () => {
		const events = await runSession((handle) =>
			Effect.gen(function* () {
				yield* handle.sendMessage(userMessage("usage"));
				return yield* takeUntil(handle, "turn.completed");
			}),
		);
		expect(events.filter((event) => event.type === "usage.updated" || event.type === "rateLimit.updated")).toEqual([
			{ type: "usage.updated", contextTokens: 1200, contextWindow: 272000 },
			{
				type: "rateLimit.updated",
				window: "5 hours",
				status: "allowed",
				usedPercent: 42,
				resetsAt: "2023-11-14T22:13:20.000Z",
			},
			{ type: "rateLimit.updated", window: "7 days", status: "rejected", usedPercent: 100, resetsAt: null },
		]);
	});
});
