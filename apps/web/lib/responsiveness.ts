// Only numeric durations survive the interaction. No sampling or timers while idle.
export const budgets = [
	["Workspace startup", 1500],
	["Thread history", 75],
	["Chat scroll interval", 17],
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
			record(key, performance.now() - start);
		});
}
export function timeFrame(key: Interaction) {
	beginTiming(key)();
}

function record(key: Interaction, duration: number) {
	const values = samples.get(key) ?? [];
	if (values.length === 100) values.shift();
	values.push(duration);
	samples.set(key, values);
}

// A frame without a scroll ends the burst, so idle time never enters the distribution.
export function scrollSampler(frame: (callback: FrameRequestCallback) => number, hidden: () => boolean) {
	let previous: number | undefined;
	let epoch = generation;
	let moved = false;
	let pending: number | undefined;
	function sample(now: number) {
		pending = undefined;
		if (!moved || hidden() || epoch !== generation) {
			previous = undefined;
			moved = false;
			return;
		}
		if (previous !== undefined && now > previous) record("Chat scroll interval", now - previous);
		previous = now;
		moved = false;
		pending = frame(sample);
	}
	return {
		scroll() {
			if (epoch !== generation) previous = undefined;
			epoch = generation;
			moved = true;
			pending ??= frame(sample);
		},
		reset() {
			previous = undefined;
			moved = false;
			const handle = pending;
			pending = undefined;
			return handle;
		},
	};
}

// Wait through one rendering opportunity after React commits the loaded workspace.
export function measureStartup(read: () => Promise<number | null>) {
	const epoch = generation;
	let cancelled = false;
	let frame = requestAnimationFrame(() => {
		frame = requestAnimationFrame(() => {
			if (cancelled || epoch !== generation) return;
			void read().then((duration) => {
				if (!cancelled && epoch === generation && duration !== null && Number.isFinite(duration) && duration >= 0)
					record("Workspace startup", duration);
			}, noop);
		});
	});
	return () => {
		cancelled = true;
		cancelAnimationFrame(frame);
	};
}
