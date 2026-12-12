export function workspaceLabel(name: string) {
	const match = /^(task|checkpoint)-([a-f0-9]{6})[a-f0-9]{42}$/.exec(name);
	if (!match) return name;
	return `${match[1] === "task" ? "Agent" : "Checkpoint"} · ${match[2]}`;
}
