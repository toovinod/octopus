---

name: octopus-design
description: Prepare an Octopus visual change for approval and compare the result with the approved design. Use for any visible change, including copy, spacing, themes and motion.
---

# Octopus design

Read the [area guide](../../../DESIGN.md) and check its source paths against the current checkout.

Identify the nearest existing component, its tokens and the state the user is trying to understand. Capture the baseline if accessible. When it is unavailable, label any reconstruction as a sketch.

Before editing, present the current and proposed appearance in chat at a comparable scale. Show the exact changed text or geometry, the interaction and the most relevant failure or narrow state. For a stream show start, partial and completed frames. Specify what remains unchanged.

For actions, map each [button role](../../../DESIGN.md#button-hierarchy) to a shared variant. Show hover and keyboard focus. Trace [feedback](../../../DESIGN.md#feedback-follows-the-operation) to real events and check repeated activation and failure recovery where applicable. For [Appearance](../../../DESIGN.md#appearance-target), compare a fresh profile with a returning user's saved choice.

For [new threads](../../../DESIGN.md#new-thread-and-first-prompt), show the centered and docked composer at the same scale. Include the execution target, a rejected first send and the transition on acceptance. Check shared button geometry at actual size.

Stop for explicit design approval. Do not treat a request to explore an idea as approval to build it. After approval, implement the shown scope with existing primitives and Tailwind utilities only. Preserve existing styling dependencies. Ask separately before any exception. Compare actual output with the approved reference, check keyboard and scroll behavior, and identify any differences before handback.
