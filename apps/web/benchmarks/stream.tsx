import { applyEvents, emptyChat } from "../lib/chatReducer.ts";
import { ChatItemView } from "../components/ChatItemView.tsx";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";

// Native pacing avoids WebKit's background timer clamp on our input.
// Leave the actual component timers and highlighting untouched.
declare const window: Window & {
	advance?: () => void;
	webkit: { messageHandlers: Record<"pace" | "results", { postMessage(value: number | string): void }> };
};
const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		window.advance = resolve;
		window.webkit.messageHandlers.pace.postMessage(ms);
	});
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
declare const TEXT_CONTROL: boolean;
const fence = typeof TEXT_CONTROL !== "undefined" && TEXT_CONTROL ? "\n```text\n" : "\n```ts\n";
const chunks = Array.from({ length: 120 }, (_, i) =>
	i < 60
		? `### Step ${i}\n\nRead **the file** and verify the result.\n\n| Name | Value |\n| --- | --- |\n| Step | ${i} |\n\n`
		: `${i === 60 ? fence : ""}export const item${i} = { value: ${i} }\n`,
);
const finalText = `${chunks.join("")}\`\`\`\n\nDone.`;

async function measure(round: number) {
	let state = emptyChat("bench");
	let last = 0;
	let previous = "";
	let plain = 0;
	let highlighted = 0;
	const gaps: number[] = [];
	const observer = new MutationObserver(() => {
		const text = host.textContent;
		if (text !== previous) {
			const now = performance.now();
			if (last) gaps.push(now - last);
			last = now;
			previous = text;
		}
		if (host.querySelector("pre.shiki")) highlighted++;
		else if (host.querySelector("pre")) plain++;
	});
	const render = (type: "message.delta" | "message.completed", text: string) => {
		state = applyEvents(state, [
			{
				sessionId: state.sessionId,
				sequence: type === "message.delta" ? null : 1,
				createdAt: "",
				event: { type, itemId: "answer", text },
			},
		]);
		const item = state.items[0];
		if (!item) throw Error("Missing message");
		flushSync(() =>
			root.render(<ChatItemView key={round} item={item} sessionId="bench" expandReasoning={false} teamLead={false} />),
		);
		host.getBoundingClientRect();
	};
	observer.observe(host, { subtree: true, childList: true, characterData: true });
	const start = performance.now();
	for (const chunk of chunks) {
		render("message.delta", chunk);
		await wait(20);
	}
	render("message.completed", finalText);
	const elapsedMs = performance.now() - start;
	await wait(350);
	observer.disconnect();
	const item = state.items[0];
	if (
		item?.kind !== "assistant" ||
		item.text !== finalText ||
		item.streaming ||
		!host.textContent.endsWith("Done.") ||
		host.querySelectorAll("table").length !== 60 ||
		!host.querySelector("pre")?.textContent.includes("item119") ||
		!gaps.length
	) {
		throw Error("Incomplete render");
	}
	gaps.sort((a, b) => a - b);
	return {
		round,
		elapsedMs,
		changes: gaps.length + 1,
		medianMs: gaps[Math.ceil(gaps.length / 2) - 1],
		p95Ms: gaps[Math.ceil(gaps.length * 0.95) - 1],
		maxMs: gaps.at(-1),
		plain,
		highlighted,
	};
}

async function run() {
	const results = [];
	for (let round = 0; round < 3; round++) results.push(await measure(round));
	window.webkit.messageHandlers.results.postMessage(JSON.stringify(results));
}
void run().catch(() => window.webkit.messageHandlers.results.postMessage("failed"));
