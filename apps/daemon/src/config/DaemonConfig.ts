import { Config, Context, Effect, Layer, Option, Redacted, Schema, Sink, Stdio, Stream } from "effect";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

class DaemonTokenMissingError extends Schema.TaggedError<DaemonTokenMissingError>()("DaemonTokenMissingError", {}) {
	override get message() {
		return "octopusd reads its token from the first line of stdin. Start it from the Octopus app.";
	}
}

class DaemonTokenInvalidError extends Schema.TaggedError<DaemonTokenInvalidError>()("DaemonTokenInvalidError", {}) {
	override get message() {
		return "octopusd got a token the Octopus app does not make. Start it from the Octopus app.";
	}
}

// What the desktop shell sends: 32 random bytes as lowercase hex. A shorter one would be easier to guess.
const DaemonToken = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

// The desktop shell writes the token on stdin rather than in the environment, because every
// agent, script and git process the daemon starts inherits its environment. It keeps stdin open
// afterwards, and the OS closes it when the shell exits for any reason, including a crash.
const readStdin = Effect.gen(function* () {
	const stdio = yield* Stdio.Stdio;
	const [firstLine, rest] = yield* stdio.stdin.pipe(
		Stream.decodeText(),
		Stream.splitLines,
		Stream.peel(Sink.head()),
		Effect.orDie,
		// The desktop writes immediately after spawn. Only the first line is required for startup.
		Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(new DaemonTokenMissingError()) }),
	);
	const token = Option.getOrElse(firstLine, () => "").trim();
	if (token === "") {
		return yield* new DaemonTokenMissingError();
	}
	if (!Schema.is(DaemonToken)(token)) {
		return yield* new DaemonTokenInvalidError();
	}
	return { token: Redacted.make(token), parentExited: Effect.orDie(Stream.runDrain(rest)) };
});

// The pages the desktop shell serves the web app from: tauri://localhost on macOS and Linux, http://tauri.localhost on Windows.
export const TAURI_ORIGINS = ["tauri://localhost", "http://tauri.localhost"];

// A dev server answers on localhost and on 127.0.0.1 alike, so a dev origin on either is allowed on both.
const withLoopbackAlias = (origin: string) => {
	const url = new URL(origin);
	if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
		return [origin];
	}
	return ["localhost", "127.0.0.1"].map((hostname) => {
		url.hostname = hostname;
		return url.origin;
	});
};

// The dev daemon makes its own token, prints it and listens on a known port next to the web dev server.
const randomToken = Effect.sync(() => ({
	token: Redacted.make(randomBytes(32).toString("hex")),
	parentExited: Effect.never,
}));

const readConfig = Effect.fn("readConfig")(function* <E, R>(
	credentials: Effect.Effect<
		{ readonly token: Redacted.Redacted<string>; readonly parentExited: Effect.Effect<void> },
		E,
		R
	>,
	defaults: { readonly port: number; readonly devOrigin: Option.Option<string> },
) {
	const port = yield* Config.Port("OCTOPUS_DAEMON_PORT").pipe(Config.withDefault(defaults.port));
	const { token, parentExited } = yield* credentials;
	const dataDir = yield* Config.String("OCTOPUS_DATA_DIR").pipe(Config.withDefault(join(homedir(), ".octopus")));
	// Set by a debug build of the desktop shell, whose window loads the web dev server instead of tauri://localhost.
	const devOrigin = yield* Config.option(Config.String("OCTOPUS_DAEMON_DEV_ORIGIN"));
	const allowedOrigins = [
		...TAURI_ORIGINS,
		...Option.toArray(Option.orElse(devOrigin, () => defaults.devOrigin)).flatMap(withLoopbackAlias),
	];
	return { port, token, dataDir, allowedOrigins, parentExited };
});

export class DaemonConfig extends Context.Service<
	DaemonConfig,
	{
		readonly port: number;
		readonly token: Redacted.Redacted<string>;
		readonly dataDir: string;
		// Browsers send the page's Origin on a WebSocket and apply no CORS to it, so the daemon checks it itself.
		readonly allowedOrigins: ReadonlyArray<string>;
		// Completes when stdin closes, which means the app that started the daemon is gone.
		readonly parentExited: Effect.Effect<void>;
	}
>()("octopus/daemon/config/DaemonConfig") {
	static readonly layer = Layer.effect(DaemonConfig, readConfig(readStdin, { port: 0, devOrigin: Option.none() }));

	static readonly devLayer = Layer.effect(
		DaemonConfig,
		readConfig(randomToken, { port: 4799, devOrigin: Option.some("http://localhost:3000") }),
	);
}
