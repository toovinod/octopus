---

name: octopus-streaming
description: Investigate uneven Octopus chat updates, code highlighting, scroll jumps, child previews or reconnect duplicates.
---

# Octopus streaming

Read the [area guide](../../../docs/internals/streaming.md) and check its source paths against the current checkout.

Classify the symptom as slow first output, bursty deltas, unstable blocks, stale activity or incorrect final content. Keep the same input, viewport and build mode for both runs. Check whether it affects a full session, a TeamActivity preview or both.

Inspect the recording before using replay. Completed messages alone cannot exercise incremental rendering. For layout or timing claims require updates across multiple frames in the real client.

Correlate adapter receipt, daemon publication, client batch and row commit using event identity. For long answers count full parses and highlight jobs. For reconnect compare snapshot replacement with ordinary append. Never log raw prompts or auth URLs.

Repeat while typing and reading above the bottom. Compare the copied final text, scroll anchor and pending tools. Report measured stages separately from suspected causes. Get [design approval](../../../DESIGN.md) before changing visible behavior.
