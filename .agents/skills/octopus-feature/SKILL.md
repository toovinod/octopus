---

name: octopus-feature
description: Trace and implement an Octopus feature crossing the web client, contracts and daemon. Use when a change spans ownership boundaries.
---

# Octopus feature

Read the [area guide](../../../docs/internals/runtime.md) and check its source paths against the current checkout.

Write the user action and observable result in one sentence. Find the nearest working sibling and trace component → store → contract → RPC handler → service → persisted or streamed result. Identify the owner of each new fact. For a proposed API verify that it exists before calling it.

If any output changes visibly, follow [design approval](../../../DESIGN.md) before implementation. Extend the owning service, keeping cancellation and expected errors observable. For a stored shape, identify old readers and test a populated upgrade. Check the reverse path after reconnect.

Exercise the action through the real entry point, including one meaningful rejection. Report which surface was exercised and update only guides whose ownership, behavior or commands changed.
