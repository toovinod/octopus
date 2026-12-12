"use client";

import { scrollSampler } from "../lib/responsiveness.ts";
import { useLayoutEffect, useRef, useMemo, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ChatState, timelineRows } from "../lib/chatReducer.ts";
import { ArrowDown } from "lucide-react";
import { useTeam } from "./TeamActivity.tsx";
import { loadOlderEvents, useAppState } from "../lib/store.ts";
import { ChatItemView } from "./ChatItemView.tsx";

// Within this many pixels of the end counts as reading the latest message, so new output keeps it in view.
const STICK_DISTANCE = 48;
// Older messages start loading this close to the top, so scrolling up rarely has to wait for them.
const LOAD_DISTANCE = 400;

export const ChatTimeline = ({ chat, footer }: { readonly chat: ChatState; readonly footer: React.ReactNode }) => {
	const { origin, feed, resolved } = useTeam();
	const task = origin && feed?.tasks.find((entry) => entry.id === origin.taskId);
	const reasoning = useAppState(({ settings }) => {
		if ((!resolved || (origin && !task)) && settings.leadReasoning !== settings.subagentReasoning) return "hidden";
		return task?.parentId ? settings.subagentReasoning : settings.leadReasoning;
	});
	// TanStack invalidates all row measurements when getItemKey changes. Content deltas
	// retain positions, so neither the key callback nor the visible row order needs to change.
	const hideReasoning = reasoning === "hidden";
	const { positions } = chat;
	const rows = useMemo(() => timelineRows(positions, hideReasoning), [positions, hideReasoning]);
	const scrollRef = useRef<HTMLDivElement>(null);
	const atEnd = useRef(true);
	const [showLatest, setShowLatest] = useState(false);
	const sampler = useMemo(
		() =>
			scrollSampler(
				(callback) => requestAnimationFrame(callback),
				() => document.hidden,
			),
		[],
	);
	useLayoutEffect(() => {
		const reset = () => {
			const handle = sampler.reset();
			if (handle !== undefined) cancelAnimationFrame(handle);
		};
		document.addEventListener("visibilitychange", reset);
		return () => {
			document.removeEventListener("visibilitychange", reset);
			reset();
		};
	}, [sampler]);
	// Where the reader was, measured from the end, and the first item then. When older items arrive above,
	// the same distance from the end keeps the same messages in view.
	const fromEnd = useRef(0);
	const firstKey = useRef<string | undefined>(undefined);
	const virtualizer = useVirtualizer({
		count: rows.keys.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => 56,
		getItemKey: rows.getItemKey,
		overscan: 6,
		gap: 14,
		paddingStart: 24,
		paddingEnd: 24,
	});

	// Runs before paint, so a growing message never shows a frame scrolled away from the end.
	useLayoutEffect(() => {
		const element = scrollRef.current;
		if (element === null) return;
		const first = rows.keys[0];
		if (atEnd.current) element.scrollTop = element.scrollHeight;
		else if (first !== firstKey.current) element.scrollTop = element.scrollHeight - fromEnd.current;
		firstKey.current = first;
		fromEnd.current = element.scrollHeight - element.scrollTop;
		// A first page shorter than the view gives nothing to scroll, so the next one loads at once.
		if (element.scrollHeight <= element.clientHeight) void loadOlderEvents();
	});

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div
				ref={scrollRef}
				className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
				onScroll={(event) => {
					sampler.scroll();
					const element = event.currentTarget;
					const nearEnd = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_DISTANCE;
					if (nearEnd !== atEnd.current) {
						atEnd.current = nearEnd;
						setShowLatest(!nearEnd);
					}
					fromEnd.current = element.scrollHeight - element.scrollTop;
					if (element.scrollTop < LOAD_DISTANCE) void loadOlderEvents();
				}}
			>
				<div className="relative mx-auto w-full max-w-3xl px-6" style={{ height: virtualizer.getTotalSize() }}>
					{virtualizer.getVirtualItems().map((row) => {
						const index = positions[String(row.key)];
						const item = index === undefined ? undefined : chat.items[index];
						return item === undefined ? null : (
							<div
								key={row.key}
								data-index={row.index}
								ref={virtualizer.measureElement}
								className="absolute inset-x-6"
								style={{ transform: `translateY(${row.start}px)` }}
							>
								<ChatItemView
									teamLead={Boolean(task?.team)}
									expandReasoning={reasoning === "expanded"}
									item={item}
									sessionId={chat.sessionId}
								/>
							</div>
						);
					})}
				</div>
				{footer}
			</div>
			{showLatest && (
				<button
					type="button"
					aria-label="Jump to latest message"
					title="Jump to latest message"
					className="absolute bottom-3 left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border bg-background text-foreground shadow-md hover:bg-accent focus-visible:ring-2"
					onClick={() => {
						const element = scrollRef.current;
						if (!element) return;
						atEnd.current = true;
						setShowLatest(false);
						element.scrollTop = element.scrollHeight;
					}}
				>
					<ArrowDown size={16} />
				</button>
			)}
		</div>
	);
};
