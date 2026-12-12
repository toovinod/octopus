import { modelCatalog as rank, modelKey as key } from "./artifact.js";
const a = (kind, ids) =>
	Object.freeze({
		kind,
		models: Object.freeze(ids.map(([id, label = id, description = ""]) => Object.freeze({ id, label, description }))),
	});
const input = Object.freeze([
	a("codex", [["z", "Other", "blue sky"], ["bluer"], ["blue"], ["b", "Blue"]]),
	a("claude", [["blue"]]),
]);
const score = [];
function probe(check) {
	try {
		score.push(Number(Boolean(check())));
	} catch {
		score.push(0);
	}
}
const fav = Object.freeze([key("claude", "blue")]),
	recent = Object.freeze([key("codex", "z")]);
const list = (q, scope = "all", r = recent) =>
	rank(input, scope, q, fav, r)
		.map((x) => x.model.id)
		.join(",");
probe(
	() =>
		key("codex", "a") !== key("claude", "a") &&
		["key", "agent", "model", "favorite", "position", "search"].every(
			(k) => k in rank(input, "all", "", fav, recent)[0],
		),
);
probe(() => list(" BLuE ").startsWith("blue,blue,b,"));
probe(() => list("blue").endsWith("bluer,z"));
probe(() => list("sky codex BLuE") === "z");
probe(
	() =>
		list("blue", "favorites") === "blue" && list("blue", "codex") === "blue,b,bluer,z" && list("sky", "claude") === "",
);
probe(() => list("  ") === "z,blue,bluer,blue,b");
probe(
	() =>
		list("", "all", Object.freeze([...recent, ...fav, ...recent])) === "z,blue,bluer,blue,b" &&
		list("", "codex", []) === "z,bluer,blue,b",
);
const many = [
	a(
		"codex",
		Array.from({ length: 10000 }, (_, i) => [String(i)]),
	),
];
const rec = many[0].models.map((m) => key("codex", m.id)).reverse();
const stress = () => {
	const t = performance.now();
	const rows = rank(many, "all", "", [], rec);
	return rows.length === 10000 && rows.every((row, i) => row.key === rec[i]) ? performance.now() - t : Infinity;
};
stress();
const ms = Array.from({ length: 5 }, stress).sort((a, b) => a - b)[2];
probe(() => ms < 250);
console.log(JSON.stringify({ score, ms }));
