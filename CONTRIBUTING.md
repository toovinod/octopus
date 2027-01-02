# Contributing to Octopus

Thanks for helping.
This guide covers how to set up, what a good change looks like and how it gets merged.

## Before you start

- For a bug, open an issue with steps to reproduce it, unless it is a one-line fix.
- For a feature or a design change, open an issue first so we can agree on the approach before you write code.
- Security issues never go in public issues. See [SECURITY.md](SECURITY.md).

## Setup

Follow the Local Development section of the [README](README.md).
`bun run setup` starts Postgres and Redis in Docker and applies the migrations, and the API applies new migrations every time it starts in development.

| Command                             | What it does                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `bun run dev`                       | Runs the web UI, the API and the desktop app with its daemon. The API applies pending migrations first. |
| `bun test`                          | Runs Bun tests. Live, Postgres and Rust coverage have separate prerequisites.                           |
| `bun run lint`                      | Checks Biome, import order, package boundaries and Effect rules. Formatting only fixes the first two.   |
| `bun run check-types`               | Runs workspace check-types scripts where defined.                                                       |
| `bun run build`                     | Runs configured build tasks through Turbo.                                                              |
| `bun run db:up` / `bun run db:down` | Starts or stops the local Postgres and Redis.                                                           |
| `bun run db:migrate`                | Applies pending cloud database migrations.                                                              |

| Path                     | What it is                                                     |
| ------------------------ | -------------------------------------------------------------- |
| `apps/desktop`           | Tauri shell that starts the daemon and loads the UI            |
| `apps/web`               | Next.js UI, built as a static export                           |
| `apps/daemon`            | `octopusd`: local database, git, workspaces and agent adapters |
| `apps/api`               | Hono API: accounts, organizations and invitations              |
| `packages/contracts`     | Schemas and RPC definitions shared by the apps                 |
| `packages/auth`          | Better Auth configuration                                      |
| `packages/db-cloud`      | Postgres schema, migrations and database service               |
| `packages/email`         | Transactional email through Resend                             |
| `scripts/sortImports.ts` | Keeps imports ordered from the longest to the shortest         |
| `scripts/effectRules.ts` | Runs the Effect checker against the rules and known exceptions |

The repo uses TypeScript 7, the native compiler, which no longer ships the `tsserver` that most editors load.
Editors that use the workspace TypeScript through `tsserver` show false "Cannot find module" errors.

- **Zed:** install the "TypeScript Language Server" extension. The repo's `.zed/settings.json` already selects it and pins TypeScript 7.0.2.
- **VS Code:** install the "TypeScript (Native Preview)" extension.

## Making a change

Start with the [engineering guide](docs/README.md). For every visual change, show the proposed design and get approval before coding as described in [DESIGN.md](DESIGN.md).

1. Branch from `main`.
2. Keep the change to one concern. A refactor and a feature are two pull requests.
3. Reproduce the problem and verify the changed implementation. Follow [the testing guide](docs/internals/testing.md) before keeping a regression test.
4. Run the gates below before submission. All must pass. For documentation changes also follow the [documentation checks](docs/README.md). Report unavailable checks explicitly.

```bash
bun run lint
```

```bash
bun run check-types
```

```bash
bun test
```

```bash
bun run build
```

The pre-commit hook checks staged files with Biome, import order and types. Never skip it with `--no-verify`.

## Database changes

- Change `schema.ts`, then generate the migration and commit it with the change:
  - Cloud database: `bun run --cwd packages/db-cloud generate:migration`
  - Local database: `bun run --cwd apps/daemon db:generate`, then add the new folder to `apps/daemon/src/database/embeddedMigrations.ts`
- Never edit a migration that has been merged.
- CI fails if a schema change has no migration, or if the migrations do not apply cleanly to an empty database.

## Generated files

Never edit these by hand: `bun.lock`, Drizzle migrations, the Better Auth schema, the Codex protocol types, `CHANGELOG.md` and `next-env.d.ts`.
Regenerate them with their tool.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`, `ci:`. Releases and the changelog are generated from them.
- Mark a breaking change with `!` (`feat!: ...`) and explain the migration path in the body.
- A pull request says what changed, why, and how you verified it.

## Releases

Releases are automated with [release-please](https://github.com/googleapis/release-please).
It keeps a release pull request open with the next version and the changelog.
Merging that pull request tags the commit `vX.Y.Z` and publishes a GitHub release.
Nobody tags or edits the changelog by hand.

Until 1.0, versions move slowly on purpose:

- `fix:` and `feat:` bump the patch version, so 0.1.0 becomes 0.1.1.
- A breaking change (`feat!:` or a `BREAKING CHANGE:` footer) bumps the minor version, so 0.1.1 becomes 0.2.0.
- `docs:`, `chore:`, `refactor:` and `test:` do not bump the version.

Merge the release pull request only when there is a build worth shipping, not after every change.
It keeps collecting changes while it stays open, so one release can cover many merged pull requests.

## Code of conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
