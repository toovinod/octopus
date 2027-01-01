# Octopus engineering guide

Use [AGENTS.md](../AGENTS.md) to select an area. The guides under internals explain the current implementation and the constraints a change must preserve. [Design](../DESIGN.md) and [verification](internals/testing.md) describe contributor expectations. The proposals describe intended behavior and open decisions. They do not establish that a feature has shipped.

## Where mistakes are expensive

| Question                                   | Evidence to inspect                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| Can I send this request again?             | [Receipt and delivery state](internals/tasks.md), then the actual session or Git result |
| What will the reviewer see?                | [Checkout source](internals/tasks.md) and [worktree ownership](internals/boundaries.md) |
| Can a stale event affect a different chat? | [Subscription ownership](internals/streaming.md) and the current session generation     |
| Did the provider support this operation?   | [Adapter and live evidence](internals/providers.md). UI replay omits the provider.      |
| Is this a shipped feature?                 | Find its contract, service and caller before following a proposal.                      |

## Future work

- [Orchestration V2](proposals/orchestration-v2.md) covers dynamic delegation by instruction, project-enabled providers, recovery, remote work and manual settlement. See the [source audit](proposals/v2/evidence.md), [tool contracts](proposals/v2/tools.md), [workflows](proposals/v2/workflows.md), [verification gates](proposals/v2/verification.md) and [milestone plan](proposals/v2/delivery.md).
- [Remote and cloud execution](proposals/machines.md) covers target identity, client reconnection, cross-machine handoff and Boat.dev as the first managed host. Mobile technology remains open.

## Maintaining this guide

Use relative links to the owning implementation in this checkout. When changing a contract, check stored data, generated inputs, readers and the next startup. When a proposal ships, move the verified constraint into its owning guide and remove the superseded proposal text. Do not keep two conflicting descriptions. Avoid snapshots of volatile limits, package versions, copied type definitions and per-PR progress logs.

For documentation changes check relative links, named symbols, package scripts, fixture contents, skill frontmatter and discovery paths. Follow each changed instruction as far as possible in an isolated environment. Label anything requiring a live account, destructive action or unavailable client. A file existing proves only that its path resolves.
