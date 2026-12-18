---

name: octopus-provider
description: Integrate or debug an Octopus harness adapter, authentication flow, model catalog or capability mismatch.
---

# Octopus provider

Read the [area guide](../../../docs/internals/providers.md) and check its source paths against the current checkout.

Identify environment, executable or SDK version, agent kind, model and auth mode without collecting secrets. Compare what the provider advertises with AgentCapabilities, listModels and the picker. Locate the first mismatch.

For stream changes correlate native IDs with session, turn and item IDs through a real adapter. Check start, partial output, completion and stop. For approvals ensure the answer reaches only its original pending request. Check what remains open after process exit.

Use sanitized replay to verify downstream presentation. A normalized recording bypasses protocol decoding. Run the installed provider for claims about its behavior and name any operation that remains unverified. Keep project trust, native login and API key handling separate.
