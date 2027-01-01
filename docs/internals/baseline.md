# Phase 0 engineering baseline

Measured on Octopus `8ae238d`, Apple M1, macOS 27.0.1 and Bun 1.4.4. These numbers describe this checkout on one host. Rerun both revisions on the same host before claiming a speedup. Use the [product budgets](../../apps/web/lib/responsiveness.ts) for actual desktop interactions.

## What to investigate first

1. **Cold code highlighting.** A first TypeScript fence repeatedly stalled text updates for over a second in the component benchmark. Compare grammar initialization, tokenization and Markdown parsing separately before choosing worker execution, preloading or caching. Preloading can move latency into startup and increase memory.
2. **Repeated rendering.** A warm answer still replaces plain code with highlighted HTML many times. Keep the last readable output stable, measure wasted work and preserve exact final text, selection and scroll position. A faster timer alone could increase the number of full parses.
3. **Delivery cadence.** A live Codex turn reached the daemon subscriber in bursts. Measure provider receipt and publication on the same turn before blaming either. Do not smooth a burst by delaying tool calls, approvals or completion.

## Reproduce the streaming workload

On macOS with Swift and WebKit supporting inactiveSchedulingPolicy, run from the repository root with workspace dependencies installed. No provider, account or daemon is used. This compiles a private local benchmark. Only run the Swift driver with the bundle just built.

```sh
(
  set -eu
  d=$(mktemp -d)
  trap 'rm -rf "$d"' EXIT
  swiftc scripts/stream.swift -o "$d/measure"
  for control in false true false true; do
    bun build apps/web/benchmarks/stream.tsx --minify \
      --define 'process.env.NODE_ENV="production"' \
      --define 'process.env.NEXT_PUBLIC_OCTOPUS_DAEMON_URL=undefined' \
      --define "TEXT_CONTROL=$control" --outfile "$d/stream.js"
    "$d/measure" "$d/stream.js"
  done
)
```

The [workload](../../apps/web/benchmarks/stream.tsx) drives the real reducer and assistant row in a nonpersistent, offscreen [WebKit view](../../scripts/stream.swift) at 768 × 800. One message grows through 60 Markdown sections with tables and 60 lines of an open fence, then completes. The control changes only the fence language from ts to text. Native pacing requests the next delta 20 ms after each synchronous render and layout read. A busy main thread can delay delivery. The observer measures gaps between changes in DOM text. Each run checks the reducer's final text, table count, last code line and ending.

| Workload                        | Runs | Median gap per run | p95 gap per run | Longest gap per run |
| ------------------------------- | ---- | ------------------ | --------------- | ------------------- |
| TypeScript, first message       | 2    | 78–79 ms           | 98–102 ms       | 1,111–1,150 ms      |
| Text, first message             | 2    | 74–75 ms           | 85–92 ms        | 128–144 ms          |
| TypeScript, subsequent messages | 4    | 77–79 ms           | 91–93 ms        | 92–104 ms           |
| Text, subsequent messages       | 4    | 75 ms              | 80–86 ms        | 84–92 ms            |

Round zero starts a fresh WebKit process. Rounds one and two reuse the loaded renderer. Report the maximum as well as percentiles because one cold stall can disappear at p95. The warm TypeScript runs produced 41 observed text changes for 120 deltas plus completion. Each had 21 mutation callbacks with plain code and 21 with Shiki markup. These counts describe DOM observations. They cannot establish how many frames users saw. Elapsed time includes input pacing. This bundle excludes the app stylesheet, Next chunk loading, virtualization, WebSocket transport and normal React scheduling. For those use the [full interaction workload](streaming.md#regression-workload).

## Startup and memory

| Boundary                                               | Samples | Median   | p95      |
| ------------------------------------------------------ | ------- | -------- | -------- |
| Compiled daemon, fresh directory to ready              | 24      | 166.9 ms | 228.4 ms |
| Compiled daemon, reopened directory to ready           | 24      | 161.1 ms | 198.2 ms |
| Fresh daemon RSS                                       | 24      | 76.4 MiB | 76.8 MiB |
| Reopened daemon RSS                                    | 24      | 73.1 MiB | 73.6 MiB |
| Replay daemon plus empty WebKit app, sequential launch | 20      | 682 ms   | 756 ms   |

For daemon measurements compile [main.ts](../../apps/daemon/src/main.ts) with the [release flags](../../apps/daemon/src/compileDaemon.ts) for this host. Repeat 24 pairs. Create a fresh temporary OCTOPUS_DATA_DIR per pair. Start a monotonic clock before spawning the binary, send a new random 32-byte lowercase hex token over stdin and keep the pipe open. Stop timing at the daemon ready line. Sample process RSS with macOS ps 300 ms later. Close stdin and verify a clean exit. Repeat on that directory before disposing of it. Report the median and nearest-rank p95. Fresh here means empty SQLite storage with ordinary OS caches. RSS excludes provider processes and web content.

The separate boot probe started [devDaemon](../../apps/daemon/src/testing/devDaemon.ts) on a free loopback port with isolated data, then loaded the production-mode Bun bundle of [App](../../apps/web/components/App.tsx) under ThemeProvider in a fresh 1200 × 800 nonpersistent WKWebView. The temporary host used the allowed Tauri origin and passed the ephemeral connection privately. It stopped at a DOM mutation with store status ready after a layout read. The median from React mount initiation to that point was 118.5 ms. This one-off probe omitted Next hydration, stylesheets, real project discovery, login shell and Tauri IPC. The packaged shell overlaps startup. Its 1,500 ms workspace budget remains unverified.

### Native desktop check

Three successful launches of an isolated release Tauri build reported **1,825, 647 and 573 ms** in order. The first exceeded the 1,500 ms target by 325 ms. Each started with a fresh profile. OS caches can persist across launches. Three readings do not establish a percentile or the reason for the outlier. Shell RSS at the signal was 96.6, 106.8 and 107.1 MiB respectively, excluding the separate WebKit and daemon processes. Do not add those numbers to the daemon samples from a different run.

Use a disposable release build with its own application identifier, home, daemon directory and production web export. The temporary build paired [runDaemon](../../apps/daemon/src/server/runDaemon.ts) with [replay services](../../apps/daemon/src/testing/testAgentServices.ts) and production stdin configuration. It recorded [workspace_rendered](../../apps/desktop/src-tauri/src/lib.rs) once and quit after sampling. Launch from the canonical executable path. In this environment the shell rejected a sidecar path through the macOS /tmp symlink. Exclude failed launches from timing and report them separately.

The clock runs from shell initialization until the ready client calls back after two frame opportunities. It excludes OS launch overhead and does not prove pixels were displayed. Compare clean and populated profiles, login shell time, WebKit initialization and daemon readiness before prioritizing a startup rewrite.

## Provider and client trace

- [Codex](../../apps/daemon/src/agents/codex/CodexAdapter.ts) maps item/agentMessage/delta by native item ID. One authorized subscription turn on CLI 0.177.4, gpt-6.3-astra, low effort used a disposable trusted Git project. The generated protocol in this checkout was 0.172.0. From send start, the service returned at 76 ms, first delta arrived at 5,592 ms and completion at 6,319 ms. The 28 deltas clustered at 5,592–5,593, 5,888–5,889 and 6,048–6,049 ms. Concatenated text, completed text and history reloaded from the service matched. This measures one short code reply through SessionService without the socket or UI. It cannot predict general provider latency or establish full version compatibility.
- [Claude](../../apps/daemon/src/agents/claude/ClaudeAdapter.ts) requests partial SDK events and combines message identity with the block index. Inspect [final block decoding](../../apps/daemon/src/agents/claude/claudeMessages.ts) when comparing deltas with completion. Existing adapter checks ran. Live Claude timing remains open.
- [SessionService](../../apps/daemon/src/sessions/SessionService.ts) keeps bounded partial content and publishes live deltas without durable sequence numbers. [The store](../../apps/web/lib/store.ts) batches events by animation frame and guards subscriptions by generation. [The reducer](../../apps/web/lib/chatReducer.ts) replaces snapshots and appends deltas. [ChatItemView](../../apps/web/components/ChatItemView.tsx) throttles growing Markdown at 60 ms and renders completed text immediately. [Highlighting](../../apps/web/lib/highlightCode.ts) uses separate GitHub syntax themes. Changing the app palette alone cannot provide syntax parity.
- [Child previews](../../apps/web/lib/agentProgress.ts) retain a short excerpt. Compare the full child session separately. Use [task ownership](tasks.md) to identify the attempt before correlating events.

## Before extending beyond local execution

Today the [client runtime](../../apps/web/lib/daemonRuntime.ts) owns a shared daemon connection. The store loads projects, workspaces and active sessions from that connection. Treat these as local identities. Before adding a second machine, follow the [machine proposal](../proposals/machines.md) and [V2 authority model](../proposals/orchestration-v2.md). Verify with two environments using the same project name and colliding local IDs.

- Scope selection, drafts, provider discovery, history cursors and approvals to the destination. The destination resolves the checkout and branch. A late lookup from the previous target must never replace the current selection.
- Keep task ownership distinct from execution location. Reconcile a lost launch acknowledgement with the original destination before retry. Test restart between dispatch and receipt, cancellation during setup and an obsolete attempt finishing after retry.
- Preserve the selected machine on disconnect. A local fallback could write to a different checkout. A second sandbox allocation could incur another charge. Verify revocation and reconnect before enabling cross-machine delegation.

## Remaining release evidence

Capture the packaged desktop's startup, retained WebKit memory, idle CPU, history load, typing and scroll timings on a populated workspace. Repeat with a streaming child, a tool waiting for approval and reconnect mid-fence. Check actual copied content and selection. Record wire bytes, subscription counts and timestamps at adapter, publication, client flush and React commit on the same trace. Never log payloads or connection URLs. This baseline establishes no regression threshold for those paths.
