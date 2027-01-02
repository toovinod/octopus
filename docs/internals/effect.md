# Writing Effect code

Read this before you add or change Effect code.
It covers how to write it. [Runtime ownership](runtime.md) covers where it belongs and [verification](testing.md) covers how to prove it works.

Copy the shape of [EmailService](../../packages/email/src/EmailService.ts) for a service and [runGit](../../apps/daemon/src/git/runGit.ts) for a child process.
Older files break some of these rules. Do not copy a pattern only because it exists.

## Before you write

Effect v4 differs from v2 and v3, and most examples online are old.
Never write an Effect API from memory.

1. Read `AGENTS.md` and `ai-docs/src` inside the installed package, at `node_modules/effect` in any workspace that depends on it. They match our version.
2. Search the package's `src` for the exact function and read its "Gotchas".
3. Find the nearest working code in this repository.

Import from the package root with `import { Effect, Schema } from "effect"`, and from module paths such as `effect/process` where the API lives there.
`bun run format` sorts imports.

## Functions

| Write                     | For                                                                    |
| ------------------------- | ---------------------------------------------------------------------- |
| `Effect.fn("Service.op")` | Service methods and real operations. The name becomes the trace span.  |
| `Effect.fnUntraced`       | Code that runs per token, event or line, and small internal helpers.   |
| `Effect.gen`              | A one-off block, such as building a layer. Never as a function's body. |
| A plain function          | Parsing, mapping and checks that cannot fail and touch nothing.        |

```ts
// Bad: no span, and a wrapper that does nothing.
const rename = (id: string, name: string) =>
	Effect.gen(function* () {
		yield* saveName(id, name);
	});
```

```ts
// Good: retries, timeouts and error mapping go after the generator.
const rename = Effect.fn("ProjectService.rename")(function* (id: string, name: string) {
	yield* saveName(id, name);
}, Effect.timeout("5 seconds"));
```

- An Effect does nothing until something runs it. Always `yield*` it, return it or fork it into a scope.
- Write `return yield* new SomeError(...)`. Without `return`, TypeScript thinks the code continues.
- Do not use `async`, `try`/`catch`, `throw` or `Promise.all` inside Effect code. Wrap a promise once, at the edge.
- Call `Effect.runPromise` and similar only at a process, UI or library callback boundary.

## Services

- Define a service with `Context.Service`, a key such as `octopus/daemon/git/GitService`, and a typed interface.
- Get dependencies with `yield*` while building the layer, so a missing one is a type error.
- Put rules, retries and recovery in the service. An RPC handler decodes, calls the service and maps errors.
- Return `Service.of({ ... })` and expose the layer as `static readonly layer`.

## Errors

Use a typed error for anything a caller can react to.
Use a defect (`Effect.die`) only for a bug that no caller can handle.

```ts
// Bad: the caller must read text, and the real reason is gone.
class TaskError extends Schema.TaggedError<TaskError>()("TaskError", { message: Schema.String }) {}

const load = readTask(id).pipe(Effect.mapError(() => new TaskError({ message: "Could not load" })));
```

```ts
// Good: one error per decision, fields to act on, and the cause kept.
class TaskNotFoundError extends Schema.TaggedError<TaskNotFoundError>()("TaskNotFoundError", {
	taskId: Schema.String,
}) {}

class TaskReadError extends Schema.TaggedError<TaskReadError>()("TaskReadError", {
	taskId: Schema.String,
	cause: Schema.Defect(),
}) {}

const load = Effect.fn("TaskStore.load")(function* (taskId: string) {
	const task = yield* readTask(taskId).pipe(Effect.mapError((cause) => new TaskReadError({ taskId, cause })));
	if (task === undefined) return yield* new TaskNotFoundError({ taskId });
	return task;
});
```

- **Wrapping:** always keep the original error in `cause`. Never copy its text into your own message.
- **Deciding:** branch on `_tag` or a literal field. Never search an error's message.
- **Fields:** use IDs, an operation name or an exit code. Leave out prompts, file contents, tokens, full command arguments and raw output.
- **Catching:** use `catchTag` or `catchTags` and name what you handle. Use `Effect.catch` only when every failure has the same answer.
- **Defects:** `catch` and `catchTag` do not recover from defects. Use `catchCause` only at an outer boundary. It also sees interruption, so never turn a cancelled operation into a success or a retry.
- **Ignoring:** handle a failure, pass it on, or log it with the reason it is safe to continue. Never drop it silently.
- **Reaching the UI:** expected errors are declared in contracts. Everything else goes through [orInternalError](../../apps/daemon/src/rpc/orInternalError.ts), which logs the cause and sends a safe error. A new internal error must be added to its tag list.

## Outside data and outside work

Files, processes, HTTP, the database and agent messages can all be wrong, slow or missing.

```ts
// Bad: throws on invalid JSON, and the type is a guess.
const settings = JSON.parse(text) as Settings;
```

```ts
// Good: a wrong shape becomes a typed error.
const decodeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(Settings));

const readSettings = Effect.fn("SettingsStore.read")(function* (text: string) {
	return yield* decodeSettings(text).pipe(Effect.mapError((cause) => new SettingsError({ cause })));
});
```

Give every outside call a time limit, and retry only what can succeed later.

```ts
const fetchCatalog = Effect.fn("Catalog.fetch")(
	function* () {
		return yield* Effect.tryPromise({
			try: (signal) => requestCatalog(signal),
			catch: (cause) => new CatalogError({ retryable: isTemporary(cause), cause }),
		});
	},
	// Each attempt gets 10 seconds.
	Effect.timeoutOrElse({
		duration: "10 seconds",
		orElse: () => Effect.fail(new CatalogError({ retryable: true, cause: "timeout" })),
	}),
	Effect.retry({
		times: 3,
		schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
		while: (error) => error.retryable,
	}),
);
```

- **Promises:** always use `Effect.tryPromise({ try, catch })`. Pass `signal` on, or a timeout leaves the real request running.
- **Retries:** always set a limit, a growing delay and a condition. Never retry a mutation unless repeating it is safe, for example with an idempotency key or a receipt check.
- **Processes:** start them through `ChildProcessSpawner` inside a scope, with a deadline and `forceKillAfter`. Cap output you keep in memory.
- **Background work:** fork into the owner's scope with `Effect.forkScoped`, so it stops with its owner.
- **Cleanup:** use `Effect.acquireRelease` or `Effect.addFinalizer`. It must also run after failure and cancellation.
- **Parallel work:** pass a number to `concurrency` when the input size can grow. Keep `"unbounded"` for a small fixed list.
- **Time:** use `Effect.sleep`, `Clock` and `DateTime`, not `setTimeout` or `Date.now()`, so tests can control it.

## Logs

A log should let someone explain a failure on a user's computer without reproducing it.

```ts
// Bad: IDs hidden in text, no cause, and possibly private output.
yield* Effect.logError(`Restore failed for ${workspaceId}: ${output}`);
```

```ts
// Good: a fixed message, the cause, and IDs as fields.
yield* Effect.logError("Could not restore the checkpoint", cause).pipe(
	Effect.annotateLogs({ workspaceId, checkpointId }),
);
```

| Level   | Use it when                                               |
| ------- | --------------------------------------------------------- |
| Error   | The user's action failed and nothing recovered it.        |
| Warning | Something went wrong and Octopus continued another way.   |
| Info    | A rare lifecycle event, such as a workspace being opened. |
| Debug   | Detail for someone investigating. Off by default.         |

- Log once, where the error is handled. If you return the error, let the caller log it.
- Never log per token, per stream event or in a tight loop.
- Never log prompts, replies, file contents, tokens, bearer URLs, environment values or raw provider messages. Keep secrets in `Redacted`.
- An error passed as a cause prints its fields, so an unsafe field in an error becomes an unsafe log.
- Do not use `console`. stdout also carries a protocol line that the desktop shell reads.

The daemon writes logs to `daemon.log` through an allowed list of field names.
A field that is not on the list is dropped and counted, and an error keeps only its type, a safe message and its place in our source.
Put a value in an annotation with an allowed name, never in the message text, because the filter does not read the message.
stdout still gets the full, unfiltered log for development.
A debug build of the desktop shell saves it and an installed one does not, but it still saves stderr, so the rules above still matter.
[Runtime ownership](runtime.md#logs-traces-and-metrics) explains the files and how to allow a new field.

## Traces

A trace shows which steps an operation took and how long each one was.

- `Effect.fn("Service.op")` already creates the span. Do not add `withSpan` around it.
- Name spans `Service.operation`. Never put an ID in the name.
- Add a field only if it helps explain a slow or failed run, such as `yield* Effect.annotateCurrentSpan({ workspaceId })`. The privacy rules for logs apply here too.
- One span per user action or outside call is right. One per token or event is not, so use `fnUntraced` there.

Finished spans are always saved to `daemon.trace.ndjson`, through the same filter as logs.
A successful database span under 50 ms is left out, and so are span events and links.
A span exported with `OCTOPUS_OTLP_URL` holds the same filtered data.
See [Runtime ownership](runtime.md#logs-traces-and-metrics).

## Tests

- Use [runServiceTest](../../apps/daemon/src/testing/runServiceTest.ts) to run the real services against a temporary directory.
- Check failures by tag with `Effect.flip` or `Effect.exit`. Test the typed error, not its text.
- For timeouts, retries and delays, provide `TestClock.layer()` and move time with `TestClock.adjust`. Wrap waits on real processes or files in `TestClock.withLive`.
- Wait for something observable, such as a `Deferred`, a status or a stream event. Never sleep and hope.
- Replace an outside system with a test layer. Do not mock our own services to make a test pass.

## Static checks

`bun run lint` runs the Effect checker through [effectRules.ts](../../scripts/effectRules.ts), before every commit and in CI.
[effectRules.json](../../scripts/effectRules.json) lists the rules.

- Fix a finding in the code. Do not silence it with a comment unless the rule is wrong for that line, and then write why next to it.
- [effectExceptions.json](../../scripts/effectExceptions.json) counts findings older than the check. Lower a count when you fix one. Never raise a count or add a file to get a change passing.
- Do not fix unrelated older findings in a feature change.

The checker cannot see a dropped cause, private data in an error, a missing time limit, an unlimited retry or a useless log. Check those yourself.

## Before you finish

1. Every new Effect API was checked against the installed version.
2. Every failure is typed, keeps its cause and is handled or passed on.
3. No error, log or span field holds private data or raw output.
4. Every outside call has a time limit, and every retry has a limit and a condition.
5. Every process, fiber and subscription stops with its owner.
6. Real operations use `Effect.fn` with a stable name.
7. Tests cover one real failure and do not sleep.
8. `bun run lint`, `bun run check-types` and the related tests pass, and no exception count went up.
