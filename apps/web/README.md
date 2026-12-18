# web

The Octopus user interface, a Next.js static export that the desktop app loads from disk.

In the desktop app it reaches the daemon through Tauri.
In a plain browser, set `NEXT_PUBLIC_OCTOPUS_DAEMON_URL` to the daemon's WebSocket URL, for example a dev daemon whose sessions replay recorded turns:

```bash
OCTOPUS_DATA_DIR="$(mktemp -d)" bun run --cwd apps/daemon dev:replay
```

It listens on port 4799, makes a fresh token on every start and prints the command that starts the web app against it, such as:

```bash
NEXT_PUBLIC_OCTOPUS_DAEMON_URL="ws://127.0.0.1:4799/rpc?token=<printed token>" bun run --cwd apps/web dev
```

Open the app at `http://localhost:3000`. [DaemonConfig](../daemon/src/config/DaemonConfig.ts) also permits the matching loopback alias and the shell origins.
Set `OCTOPUS_DAEMON_DEV_ORIGIN` on the dev daemon when using a different trusted development origin. Never share the printed URL or build a production bundle with it.
See [verification limits](../../docs/internals/testing.md) before using replay as evidence for streaming or provider behavior.
Stop the daemon with Ctrl+C.

Follow [the design and Tailwind rules](../../DESIGN.md) before changing the UI. Reuse controls from `packages/ui`.
Add one with `bunx --bun shadcn@latest add <name>` from `packages/ui`, then replace its `from "cn"` import with `@repo/ui/lib/utils`.
