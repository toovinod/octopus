// Lower is a better match: the file name starts with the query, then contains it, then the path
// contains it, then the query's letters appear in order. Null means no match.
const scoreOf = (lower: string, name: string, query: string): number | null => {
	if (name.startsWith(query)) return 0;
	if (name.includes(query)) return 1;
	if (lower.includes(query)) return 2;
	let at = 0;
	for (const char of query) {
		const found = lower.indexOf(char, at);
		if (found === -1) return null;
		at = found + char.length;
	}
	return 3;
};

export const indexFilePaths = (paths: ReadonlyArray<string>) =>
	paths
		.map((path) => {
			const lower = path.toLowerCase();
			return { path, lower, name: lower.slice(lower.lastIndexOf("/") + 1) };
		})
		.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));

// The best `limit` paths for what the user typed after "@". Ties go to the shorter path.
export const rankFilePaths = (
	paths: ReturnType<typeof indexFilePaths>,
	query: string,
	limit: number,
): ReadonlyArray<string> => {
	const wanted = query.toLowerCase();
	// The index is already ordered by length and name. Keep only the best candidates per score.
	const buckets: Array<Array<string>> = [[], [], [], []];
	for (const { path, lower, name } of paths) {
		const score = scoreOf(lower, name, wanted);
		if (score === null) continue;
		const bucket = buckets[score];
		if (bucket && bucket.length < limit) bucket.push(path);
		if (score === 0 && bucket?.length === limit) break;
	}
	return buckets.flat().slice(0, limit);
};
