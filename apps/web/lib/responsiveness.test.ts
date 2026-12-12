import { clearTimings, scrollSampler, summary } from "./responsiveness.ts";
import { expect, test } from "bun:test";

test("scroll timings exclude pauses, hidden windows, resets and duplicate events", () => {
	clearTimings();
	const queue: FrameRequestCallback[] = [];
	let hidden = false;
	const sampler = scrollSampler(
		(callback) => queue.push(callback),
		() => hidden,
	);
	const tick = (now: number) => {
		expect(queue).toHaveLength(1);
		queue.shift()?.(now);
	};
	const move = (now: number) => {
		sampler.scroll();
		sampler.scroll();
		tick(now);
	};
	move(0);
	move(16);
	move(66);
	tick(82);
	expect(queue).toHaveLength(0);
	move(1000);
	hidden = true;
	tick(1016);
	hidden = false;
	move(2000);
	expect(summary("Chat scroll interval")).toEqual({ count: 2, median: 16, p95: 50 });
	clearTimings();
	move(3000);
	expect(summary("Chat scroll interval").count).toBe(0);
	for (let i = 1; i <= 120; i++) move(3000 + i * 8);
	expect(summary("Chat scroll interval")).toEqual({ count: 100, median: 8, p95: 8 });
	expect(sampler.reset()).toBe(1);
	expect(sampler.reset()).toBeUndefined();
	clearTimings();
});
