// Only numeric durations survive the interaction. No listeners or timers while idle.
export const budgets = [
	["Thread history", 75],
	["Composer input", 16],
	["Model picker", 50],
	["Thread sidebar", 50],
	["Workspace sidebar", 50],
] as const;
type Interaction = (typeof budgets)[number][0];
const samples = new Map<Interaction, number[]>();
let generation = 0;
export function clearTimings() {
	generation++;
	samples.clear();
}
export function summary(key: Interaction) {
	const sorted = [...(samples.get(key) ?? [])].sort((a, b) => a - b);
	const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
	return { count: sorted.length, median: percentile(0.5), p95: percentile(0.95) };
}
const noop = () => {};
// Call the returned function when async work is ready. The next animation frame is a
// rendering opportunity, not proof that pixels have reached the display.
export function beginTiming(key: Interaction) {
	if (typeof document === "undefined" || document.hidden || typeof requestAnimationFrame === "undefined") return noop;
	const start = performance.now();
	const epoch = generation;
	return () =>
		requestAnimationFrame(() => {
			if (epoch !== generation || document.hidden) return;
			const duration = performance.now() - start;
			const values = samples.get(key) ?? [];
			if (values.length === 100) values.shift();
			values.push(duration);
			samples.set(key, values);
		});
}
export function timeFrame(key: Interaction) {
	beginTiming(key)();
}
