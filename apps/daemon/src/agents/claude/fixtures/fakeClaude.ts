#!/usr/bin/env bun
// Stands in for the user's `claude`. `auth login` behaves like the real one on a terminal: it
// prints the sign-in link as an OSC 8 hyperlink, then waits for a pasted code. Its account lives in files of
// CLAUDE_CONFIG_DIR, and without one it keeps none, so a test can never reach the user's own.
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";

const out = Bun.stdout.writer();
const args = Bun.argv.slice(2);
// Flag settings come first, as the real CLI wants them before its subcommand.
const settings = args[0] === "--settings" ? JSON.parse(args.splice(0, 2)[1] ?? "{}") : {};
const [command, subcommand, method = ""] = args;
const file = (name: string) => `${Bun.env.CLAUDE_CONFIG_DIR ?? "/nonexistent"}/${name}`;
// The addresses claude 2.1.358 signs in at.
const loginPages: Record<string, string> = {
	"--claudeai": "https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=abc",
	"--console": "https://platform.claude.com/oauth/authorize?code=true&client_id=test&state=abc",
	"--sso": "https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=abc&login_method=sso",
};

if (command === "auth" && subcommand === "login") {
	const url = loginPages[method];
	// A key in its environment would outrank the sign-in.
	if (url === undefined || Bun.env.ANTHROPIC_API_KEY !== undefined) process.exit(1);
	out.write("Opening browser to sign in…\r\n");
	out.write(`If the browser didn't open, visit:\r\n\x1b]8;;${url}\x07${url}\x1b]8;;\x07\r\n`);
	out.write("Paste code here if prompted > ");
	out.flush();
	for await (const line of console) {
		const success = line.trim() === "good-code";
		out.write(success ? "Login successful.\r\n" : "Invalid code\r\n");
		out.flush();
		if (success && method === "--console") writeFileSync(file("console"), "");
		process.exit(success ? 0 : 1);
	}
} else if (command === "auth" && subcommand === "logout") {
	appendFileSync(file("logouts"), `${process.pid}\n`);
	// "logout-hangs" never answers, and "logout-fails" keeps the login.
	if (existsSync(file("logout-hangs"))) await new Promise((resolve) => setTimeout(resolve, 60_000));
	if (existsSync(file("logout-fails"))) process.exit(1);
	rmSync(file("console"), { force: true });
	writeFileSync(file("signed-out"), "");
} else {
	// Reports an API key login when one is in its environment, or when its settings file names an apiKeyHelper
	// that the flag settings do not empty, as the real CLI does.
	// The fields and values are those of claude 2.1.358.
	// FAKE_CLAUDE_MANAGED is a credential from the computer's managed settings, which outrank the flag settings.
	const managed = Bun.env.FAKE_CLAUDE_MANAGED;
	const status =
		Bun.env.ANTHROPIC_API_KEY !== undefined || managed === "key"
			? { loggedIn: true, authMethod: "api_key", apiKeySource: "ANTHROPIC_API_KEY" }
			: managed === "helper" || (Bun.env.FAKE_CLAUDE_API_KEY_HELPER !== undefined && settings.apiKeyHelper !== "")
				? { loggedIn: true, authMethod: "api_key_helper", apiKeySource: "apiKeyHelper" }
				: existsSync(file("console"))
					? { loggedIn: true, authMethod: "api_key", apiKeySource: "/login managed key", email: "dev@example.com" }
					: existsSync(file("signed-out"))
						? { loggedIn: false, authMethod: "none" }
						: { loggedIn: true, authMethod: "claude.ai", email: "dev@example.com" };
	out.write(existsSync(file("status-fails")) ? "not json\n" : `${JSON.stringify(status)}\n`);
	out.flush();
	process.exit(status.loggedIn ? 0 : 1);
}
