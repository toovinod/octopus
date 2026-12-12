import { AgentKind } from "@repo/contracts/AgentSession";

export const providers = {
	claude: { name: "Claude Code", account: "Claude", keyHint: "sk-ant-...", login: "provider-code" },
	codex: { name: "Codex", account: "ChatGPT", keyHint: "sk-...", login: "external" },
} as const satisfies Record<
	AgentKind,
	{ name: string; account: string; keyHint: string; login: "provider-code" | "external" }
>;

export const taskProvider = (value: unknown) => AgentKind.literals.find((kind) => kind === value);
