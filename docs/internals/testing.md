# Verification and permanent tests

Every behavior change needs evidence from the changed implementation. A narrow change can ship with zero new tests. Run the [repository gates](../../CONTRIBUTING.md) for code changes. For documentation, also check links, paths, commands, consistency and skill discovery. Do not run a mutating command just to check its spelling.

## Pick the path that can disprove the claim

| Claim                                 | Evidence                                                                                                                            | Limit                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Chat no longer jumps                  | Reproduce in the real app with the same replay, scroll and viewport. Capture before and after including motion.                     | A reducer assertion cannot show layout.     |
| Retry creates one child               | Invoke the real service against temporary SQLite and Git. Repeat the request and inspect IDs, deliveries and files after restart.   | A spy call count cannot show durable state. |
| Codex or Claude supports an operation | Run that installed harness with an authorized account in a disposable project. Record version, options and outcome without secrets. | Replay bypasses the live protocol.          |
| A terminal handles input              | Run the real PTY and observe input, resize and exit.                                                                                | A pipe lacks terminal semantics.            |
| A change is faster                    | Use [the performance procedure](streaming.md) before and after.                                                                     | Passing tests give no latency guarantee.    |

## Replay locally

From the repository root run

```sh
OCTOPUS_DATA_DIR="$(mktemp -d)" bun run --cwd apps/daemon dev:replay
```

Use the printed command in a second shell at the root. Keep the temporary URL private. Follow [web development](../../apps/web/README.md) for ports and origins. Use a throwaway project. Stop both processes after the scenario. The real daemon uses ReplayAdapter and normalized events from devChatTurns.json. The [bundled turns](../../apps/daemon/src/testing/fixtures/devChatTurns.json) exercise tool and approval states, completed replies and failure reporting. They have no message deltas. [ReplayAdapter](../../apps/daemon/src/agents/replay/ReplayAdapter.ts) emits recorded events and waits for requests. It does not synthesize token timing. A successful run cannot establish streaming smoothness, native tool registration, provider authentication or desktop IPC. Redact recordings before retaining them.

For related logic start with existing suites, for example

```sh
bun test ./apps/web/lib/chatReducer.test.ts ./apps/web/lib/highlightCode.test.ts
bun test ./apps/daemon/src/orchestration/Orchestrator.test.ts ./apps/daemon/src/orchestration/TaskStore.test.ts
```

Read live suite guards before running. A skipped live suite is no evidence of provider behavior. If credentials or authorization are unavailable, report that specific gap. Never silently substitute a simulated provider for a live result.

## Decide what to keep

1. For a fix, reproduce on the old behavior and rerun the same scenario after the change. For a feature, exercise the real success and most consequential failure path.
2. Name the realistic regression existing checks miss. Keep coverage for consequential protocol, security, migration, data loss, duplicate execution, stuck work or frequently used broken behavior. Prefer an assertion in the closest existing suite. Add a file only for a distinct missing boundary and explain why.
3. Skip permanent tests for styling, wording, trivial wiring and type guarantees. Avoid mirrored implementation logic, source-string matches, mocked success paths and repeated tests at every layer. Use actual databases, temporary directories, real processes and recorded events where appropriate. Wait for an observable milestone. Arbitrary sleeps and retries can hide races.
4. Record the starting state, command or interaction, expected result, observed result and unverified areas. Remove only your own disposable proof artifacts. Preserve existing tests unless a scoped change calls for their revision.

## What a green run can miss

- [CI](../../.github/workflows/ci.yml) separates Bun checks, database migration checks and desktop builds. PostgreSQL suites need an isolated TEST_DATABASE_URL. Run them in the owning packages as CI does. Do not point them at a development or production database. Rust checks run in apps/desktop/src-tauri after building the desktop dependencies.
- [The live orchestration suite](../../apps/daemon/src/orchestration/Orchestrator.live.test.ts) registers its Codex case only when OCTOPUS_LIVE_CODEX_MODEL is supplied. It consumes quota. Verify authorization first. A green default run may contain no live case at all.
- [Orchestrator tests](../../apps/daemon/src/orchestration/Orchestrator.test.ts) exercise persisted follow-up recovery and selective handoff. Check the assertions before describing coverage. Preserving a role in a task row cannot prove that a live provider enforced its mode.
- For a changed prompt, tool description or skill, check a real failure case and a nearby ordinary request that should remain unaffected. Use the current text from its owner, remove private data and compare repeated outcomes on the same authorized model. Record unexpected tool calls and failures as well as successes. A frontmatter validator proves structure only.

## Review a proposed regression test

Ask which production failure would escape existing checks, why a user would care and which assertion would fail before the change. Keep focused coverage for consequential changes to persistence, authorization, provider protocols, worktree safety or lost work. Exercise one representative caller at the lowest boundary that reproduces the failure. A timer expiring is a guard against a hung run. It cannot prove the operation completed. Prefer a persisted outcome, stream event, process exit or explicit completion signal.
