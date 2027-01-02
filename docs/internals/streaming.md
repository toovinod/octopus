# Conversation streams and thread ownership

## Distinguish the feeds

| Feed                  | Source and consumer                                                                                                                                                           | Recovery rule                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Visible conversation  | [SessionService.subscribe](../../apps/daemon/src/sessions/SessionService.ts) → [store.follow](../../apps/web/lib/store.ts) → [chatReducer](../../apps/web/lib/chatReducer.ts) | Resume from the last applied durable sequence. Replace partial text with a snapshot.                |
| Team activity         | [TaskStore.watch](../../apps/daemon/src/orchestration/TaskStore.ts) → [TeamActivity](../../apps/web/components/TeamActivity.tsx)                                              | Merge changed tasks by identity. Replace on snapshot. A reconnect starts a new watch.               |
| Running child preview | TeamActivity's LiveProgress → [agentProgress](../../apps/web/lib/agentProgress.ts)                                                                                            | A bounded recent excerpt can be empty or truncated. Open the actual session to inspect work.        |
| Thread organization   | [threadShelf](../../apps/web/lib/threadShelf.ts) and [store](../../apps/web/lib/store.ts)                                                                                     | Pins, archive, unread and closed tabs are stored locally. They cannot establish daemon task status. |

Closing a tab leaves the chat in the sidebar. Archiving a thread changes the local shelf. Archiving a workspace is a daemon action that can affect files. Do not substitute one action for another. [Manual Settle](../proposals/orchestration-v2.md) is proposed separately.

`watchSessions` also carries `quiet`, which is live only. Setting or clearing it leaves `updatedAt` as it was, so a client must accept a change with an equal `updatedAt` and drop only older ones. See [silent helpers](tasks.md#when-a-helper-goes-silent).

## A reconnect during a code block

1. The daemon registers the live subscription and captures partial output under the same lock. It buffers live arrivals while paging stored history, then emits partial snapshots and drains the buffer. Durable sequence numbers permit deduplication. In-flight text has no durable sequence and may be bounded.
2. The reducer appends ordinary deltas and replaces text for snapshots. Completed text wins over a late snapshot. A repeated partial snapshot must not duplicate a prefix. Keep tool output separate from assistant bodies.
3. The visible chat batches updates per animation frame. On stream end it flushes pending events before resuming. A subscription that falls behind can receive `ResubscribeRequiredError`. The chat generation prevents callbacks from an old view from taking over the new one. [followReattaching](../../apps/web/lib/followReattaching.ts) has different retry behavior for other feeds. Do not assume they share one retry policy.
4. On daemon restart the in-memory stream is gone. Check the persisted turn outcome and requests. Do not reconstruct a live provider or replay the last send just because partial text disappeared.

## Rendering and measurement

[ChatTimeline](../../apps/web/components/ChatTimeline.tsx) virtualizes rows. An unstable key invalidates measurements. One growing visible message can still dominate rendering. [ChatItemView](../../apps/web/components/ChatItemView.tsx) throttles updates, reparses the growing Markdown and uses the final text directly on completion. A changing fence may revert to plain code while [Shiki](../../apps/web/lib/highlightCode.ts) catches up. Ignoring stale results does not recover CPU already spent.

Identify the first uneven stage before tuning. Compare adapter arrival, daemon publication, client flush, React commit and subsequent frame opportunities. Use monotonic durations inside each process and correlate item identities without capturing text. Measure cold grammar loading separately. Count highlight jobs, parses, commits, row measurements, bytes and active subscriptions. A frame callback alone cannot establish paint time.

For an incremental renderer, compare the completed output against a full parse. A later line can change a preceding list, table, reference or fence. Keep a stable container and preserve selection, copy fidelity and the reading anchor. A text diagram needs fixed-width text. A Mermaid fence currently follows the ordinary code path. Any proposed renderer needs an inert source fallback, bounded work and explicit [visual approval](../../DESIGN.md).

## Regression workload

Start with the [Phase 0 baseline and repeatable WebKit workload](baseline.md) for a controlled comparison.

Use a recording that actually contains deltas and a way to pace them across frames. The [default development turns](../../apps/daemon/src/testing/fixtures/devChatTurns.json) do not provide this workload. Include a long fence, tool activity, incomplete Markdown, completion and interruption. Switch to a child, type while output arrives, scroll above the end, reconnect and compare final text and outstanding requests with an uninterrupted run.

Use the [current responsiveness budgets](../../apps/web/lib/responsiveness.ts) as targets. Alternate baseline and candidate on one machine with matching production build mode, display, input and concurrency. Separate cold opens from revisits. Report sample count, median and p95. Compare transferred bytes in both directions, repeated subscriptions, idle CPU, daemon memory and retained webview memory after warm-up. Repeat the baseline to estimate noise. Keep instrumentation identical. A local microbenchmark cannot establish desktop latency.

## Working-turn follow-ups

[Composer](../../apps/web/components/Composer.tsx) reads the window's Chat preference. Queue is the default. Use Command or Control with Enter to invert one follow-up. When modified Enter is already the send shortcut, add Alt to invert. A provider without steering capability queues the message.

[SessionService](../../apps/daemon/src/sessions/SessionService.ts) returns the message ID on send. Use it for edit, delete and steer. Editing changes text in place and retains images. [The agent session](../../apps/daemon/src/agents/makeAgentSession.ts) serializes promotion with dequeue and stop. A missed active turn leaves the item queued. An uncertain manual steer removes it from automatic dispatch and warns the user to check delivery. Claude accepts input through its SDK and can process it as another turn. Codex targets its active turn ID. Neither route guarantees immediate interruption.

Queue contents belong to the running session. The renderer tracks its own pending sends. Reloading the renderer does not reconstruct this list, and queued items are not a durable outbox.
