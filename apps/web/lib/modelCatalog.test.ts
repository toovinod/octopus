import { AgentInfo, type AgentKind } from "@repo/contracts/AgentSession";
import { modelKey, modelCatalog } from "./modelCatalog.ts";
import { test, expect } from "bun:test";

function provider(kind: AgentKind) {
	return new AgentInfo({
		kind,
		availability: { status: "ready", account: null },
		authModes: ["subscription"],
		authMode: "subscription",
		defaultModel: "alpha",
		models: ["alpha", "beta"].map((id) => ({
			id,
			label: id,
			description: "Fast model",
			efforts: ["low"],
			defaultEffort: "low",
			contextWindow: 32000,
			supportsImages: true,
		})),
		capabilities: {
			resume: true,
			interrupt: true,
			fileChangeApprovals: true,
			mcpApprovals: false,
			steerWhileRunning: false,
			modes: ["ask"],
		},
	});
}
const agents = [provider("codex"), provider("claude")];
test("favorites and recent selections stay provider-specific for shared model IDs", () => {
	const favorite = modelKey("claude", "alpha");
	const recent = modelKey("codex", "beta");
	expect(modelCatalog(agents, "favorites", "", [favorite], []).map((r) => r.key)).toEqual([favorite]);
	expect(
		modelCatalog(agents, "all", "", [favorite], [recent])
			.slice(0, 2)
			.map((r) => r.key),
	).toEqual([recent, favorite]);
});
test("model search matches terms across labels and providers and respects scope", () => {
	expect(modelCatalog(agents, "all", " BETA  codEX fast ", [], []).map((r) => r.key)).toEqual([
		modelKey("codex", "beta"),
	]);
	expect(modelCatalog(agents, "claude", "codex", [], [])).toEqual([]);
	expect(modelCatalog([], "all", "", [], [])).toEqual([]);
});

test("exact and prefix matches outrank recent description hits without changing inputs", () => {
	const source = provider("codex");
	const catalog = [
		{
			...source,
			models: ["other", "skyline", "sky"].map((id) => ({
				efforts: ["low"],
				defaultEffort: "low",
				contextWindow: 32000,
				supportsImages: true,
				id,
				label: id,
				description: "sky",
			})),
		},
	];
	const recent = Object.freeze(["other", "skyline", "other"].map((id) => modelKey("codex", id)));
	const ordered = (query: string) => modelCatalog(catalog, "all", query, [], recent).map((r) => r.model.id);
	expect(ordered(" SKY ")).toEqual(["sky", "skyline", "other"]);
	expect(ordered(" ")).toEqual(["other", "skyline", "sky"]);
});
