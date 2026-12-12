import type { AgentInfo, AgentKind } from "@repo/contracts/AgentSession";

export const modelKey = (provider: AgentKind, id: string) => JSON.stringify([provider, id]);

function searchRank(query: string, id: string, label: string): number {
	if (!query || id === query || label === query) return 0;
	if (id.startsWith(query) || label.startsWith(query)) return 1;
	return 2;
}

export function modelCatalog(
	agents: readonly AgentInfo[],
	scope: AgentKind | "all" | "favorites",
	query: string,
	favorites: readonly string[],
	recent: readonly string[],
) {
	const normalized = query.trim().toLowerCase();
	const words = normalized.split(/\s+/);
	const favoriteKeys = new Set(favorites);
	const positions = new Map<string, number>();
	recent.forEach((key, index) => {
		if (!positions.has(key)) positions.set(key, index);
	});

	const rows = agents.flatMap((agent) =>
		agent.models.map((model) => {
			const key = modelKey(agent.kind, model.id);
			const favorite = favoriteKeys.has(key);
			const position = positions.get(key) ?? -1;
			const search = [agent.kind, model.id, model.label, model.description].join(" ").toLowerCase();
			const rank = searchRank(normalized, model.id.toLowerCase(), model.label.toLowerCase());
			return { rank, row: { key, agent, model, favorite, position, search } };
		}),
	);

	return rows
		.filter(
			({ row }) =>
				(scope === "all" || (scope === "favorites" ? row.favorite : scope === row.agent.kind)) &&
				words.every((word) => row.search.includes(word)),
		)
		.sort(
			(a, b) =>
				a.rank - b.rank ||
				(a.row.position < 0 ? recent.length : a.row.position) - (b.row.position < 0 ? recent.length : b.row.position) ||
				Number(b.row.favorite) - Number(a.row.favorite),
		)
		.map(({ row }) => row);
}
