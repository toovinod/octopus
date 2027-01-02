# Working on Octopus

Octopus lets a user direct coding harnesses from one desktop workspace. A user should always be able to identify the agent, its checkout, what changed and whether anything needs their attention. Preserve user data and ask before destructive changes.

## Start here

1. Inspect `git status --short` and the relevant diff. Preserve unrelated edits. Read the matching guide below and trace one real action through its callers and consumers before editing.
2. State the observable outcome and what must keep working. Reproduce bugs through the implementation. If a choice changes user data, permissions, cost, workflow or product behavior beyond the request, explain the tradeoff and ask before deciding.
3. **Every visual change requires explicit approval before coding.** Show the proposed appearance in chat, including interaction and affected states. This covers copy, spacing, themes and motion. **Use Tailwind only for new UI.** Preserve existing styling dependencies. Ask before any exception. Follow [DESIGN.md](DESIGN.md).
4. Keep the diff to the agreed behavior. A proposal describes future work. It grants no implementation permission and supplies no callable API.

## Internal docs by area

| Area                                                        | Read first                                                                                        | Procedure                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Desktop boot, daemon, Effect, RPC, SQLite                   | [Runtime and vocabulary](docs/internals/runtime.md)                                               | [Feature](.agents/skills/octopus-feature/SKILL.md)             |
| Writing or reviewing any Effect code                        | [Writing Effect code](docs/internals/effect.md)                                                   | [Verification](.agents/skills/octopus-verify/SKILL.md)         |
| Harnesses, login, modes, tools, model selection             | [Provider boundary](docs/internals/providers.md)                                                  | [Provider](.agents/skills/octopus-provider/SKILL.md)           |
| Team creation, scheduler, child results, handoff, retry     | [Local tasks](docs/internals/tasks.md)                                                            | [Orchestration](.agents/skills/octopus-orchestration/SKILL.md) |
| Chat, child previews, history, reconnect, performance       | [Streaming](docs/internals/streaming.md)                                                          | [Stream diagnosis](.agents/skills/octopus-streaming/SKILL.md)  |
| Thread organization, controls, settings, appearance         | [Design](DESIGN.md) and [thread ownership](docs/internals/streaming.md)                           | [Visual review](.agents/skills/octopus-design/SKILL.md)        |
| Files, trust, Git, checkpoints, terminal, accounts, updates | [Workspace boundaries](docs/internals/boundaries.md)                                              | [Verification](.agents/skills/octopus-verify/SKILL.md)         |
| Tests, replay, model behavior, review evidence              | [Verification policy](docs/internals/testing.md) and [contributor gates](CONTRIBUTING.md)         | [Verification](.agents/skills/octopus-verify/SKILL.md)         |
| Architecture proposals only                                 | [Orchestration V2](docs/proposals/orchestration-v2.md) and [machines](docs/proposals/machines.md) | Compare with the current owner before planning                 |

## Protect the running workspace

- Use disposable repositories and an isolated daemon data directory for verification. Never run a test daemon against the live database. Stop only processes you started and can identify. A worktree isolates files but can still share Git refs and user credentials.
- Keep bearer URLs, prompts, attachments, keychain values and raw provider payloads out of diagnostic logs and shared evidence. Use sanitized fixtures. Never weaken trust, approval, origin or path checks to get a test passing.
- In cmux prefer installed Dia through cmux-cua. Read its bundled instructions and inspect Dia with `get_app_state` first. If unavailable, explain the limitation and get agreement before switching browsers. Never request iab from cmux.

## Implement at the owner

- Use Bun for workspace scripts. Follow [repository boundaries](scripts/boundaries.ts). The renderer consumes contracts. The daemon owns local execution. The account API owns account operations. Keep domain behavior out of transport handlers.
- Decode external values once at the boundary. Preserve typed errors, cancellation and resource cleanup. Keep protocol quirks in adapters. A provider-specific branch in shared code needs an explicit capability or a documented reason.
- Check every applicable entry point, including shortcuts, command palette, agent tools and the inverse operation. For shared changes check both harnesses, the development client and Tauri-specific paths. Identify unsupported cases honestly.
- Treat command acceptance, provider completion, result delivery and Git integration as different facts. Never replay a mutation merely because a socket reconnected. Check the receipt and actual side effect first.
- Keep generated outputs under their generators. Follow [migration and release rules](CONTRIBUTING.md). Never publish or open a PR without authorization.

## Demonstrate the result

Run the changed implementation and the closest relevant checks first. Follow the [testing guide](docs/internals/testing.md) for proof and permanent coverage. Replay can demonstrate client behavior. Claims about a real provider require live proof. No new test file by default. Give the scenario, observed outcome, checks run, skipped paths and remaining risks. A passing build cannot establish visual approval or absence of regressions.

## Keep instructions accurate

Code and schemas establish current behavior. Explicit product decisions govern intended behavior. If they differ, identify the gap before acting. Update or remove stale guidance in the same change when ownership, constraints or supported procedures change. Link to volatile values in source. Keep one owner for each rule. Record a recurring failure as a short prevention step only after verifying it. Never preserve private examples or turn an unapproved suggestion into policy.
