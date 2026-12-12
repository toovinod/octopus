import type { AgentInfo, AgentKind } from "@repo/contracts/AgentSession";

export const modelKey = (provider: AgentKind, id: string) => JSON.stringify([provider, id]);
export function modelCatalog(
	agents: readonly AgentInfo[],
	scope: AgentKind | "all" | "favorites",
	query: string,
	favorites: readonly string[],
	recent: readonly string[],
) {
	const words = query.trim().toLowerCase().split(/\s+/);
	const rows = agents.flatMap((agent) =>
		agent.models.map((model) => {
			const key = modelKey(agent.kind, model.id);
			const favorite = favorites.includes(key);
			const position = recent.indexOf(key);
			const search = [agent.kind, model.id, model.label, model.description].join(" ").toLowerCase();
			return { key, agent, model, favorite, position, search };
		}),
	);
	return rows
		.filter(
			(row) =>
				(scope === "all" || (scope === "favorites" ? row.favorite : scope === row.agent.kind)) &&
				words.every((word) => row.search.includes(word)),
		)
		.sort(
			(a, b) =>
				(a.position < 0 ? Infinity : a.position) - (b.position < 0 ? Infinity : b.position) ||
				Number(b.favorite) - Number(a.favorite),
		);
}
