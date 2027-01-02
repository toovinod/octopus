"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { agentProgress, type Progress } from "../lib/agentProgress.ts";
import type { SessionEvent } from "@repo/contracts/SessionEvent";
import { Network, ArrowUpLeft, ChevronRight } from "lucide-react";
import type { TaskUpdate } from "@repo/contracts/TaskRpcs";
import { callDaemon, errorMessage, followDaemon } from "../lib/daemonRuntime.ts";
import { followReattaching } from "../lib/followReattaching.ts";
import { ResetNote } from "./LimitPauseBar.tsx";
import { mergeRows } from "../lib/taskGraph.ts";
import { openTaskSession, setPanel, toast, useAppState } from "../lib/store.ts";

type Origin = { workspaceId: string; taskId: string; attempt: number };
type Feed = { workspaceId: string; feed: TaskUpdate | null; failure: string; connected: boolean };
const empty: Feed = { workspaceId: "", feed: null, failure: "", connected: false };
const Team = createContext<Feed & { resolved: boolean; origin: Origin | null; refresh: () => void }>({
	...empty,
	resolved: false,
	origin: null,
	refresh: () => {},
});
export const useTeam = () => useContext(Team);

export function TeamProvider({ children }: { children: ReactNode }) {
	const sessionId = useAppState((s) => s.selectedSessionId);
	const workspace = useAppState((s) => s.selectedWorkspaceId);
	const sessionStatus = useAppState((s) => (sessionId ? s.sessions[sessionId]?.status : undefined));
	const watching = useAppState((s) => s.panel.open && s.panel.tab === "tasks");
	const [lookup, setLookup] = useState<{ id: string; origin: Origin | null } | null>(null);
	const [state, setState] = useState(empty);
	const [revision, retry] = useState(0);
	const ready = useAppState((s) => s.connection.status === "ready");
	const origin = lookup?.id === sessionId ? lookup.origin : null;
	// A chat can acquire its first task after the initial origin lookup.
	const tracking = watching || sessionStatus === "running" || sessionStatus === "awaitingApproval";
	const workspaceId = origin?.workspaceId ?? (tracking ? workspace : null);
	const root =
		tracking && state.workspaceId === workspace
			? state.feed?.tasks.find((t) => t.conversation && t.sessionId === sessionId)
			: undefined;
	useEffect(() => {
		if (!ready || !sessionId || origin) return;
		if (root) {
			setLookup({ id: sessionId, origin: { workspaceId: root.workspaceId, taskId: root.id, attempt: root.attempt } });
			return;
		}
		let disposed = false;
		void callDaemon((d) => d.taskOrigin({ sessionId })).then(
			(result) => {
				if (!disposed) setLookup({ id: sessionId, origin: result });
			},
			() => {
				if (!disposed) setLookup({ id: sessionId, origin: null });
			},
		);
		return () => {
			disposed = true;
		};
	}, [ready, sessionId, origin, root]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly reopens the stream.
	useEffect(() => {
		setState(empty);
		if (!workspaceId) return;
		return followReattaching<TaskUpdate>((handlers) => followDaemon((d) => d.watchTasks({ workspaceId }), handlers), {
			onItem(update) {
				setState((old) => ({
					workspaceId,
					connected: true,
					failure: "",
					feed: {
						snapshot: update.snapshot,
						tasks: mergeRows(old.feed?.tasks ?? [], update.tasks, update.snapshot),
						events: mergeRows(old.feed?.events ?? [], update.events, update.snapshot).slice(-500),
					},
				}));
			},
			onDrop() {
				setState((old) => ({ ...old, workspaceId, connected: false, failure: "Connection lost. Reconnecting…" }));
			},
			onReattach() {},
			onEnd(error) {
				setState((old) => ({
					...old,
					workspaceId,
					connected: false,
					failure: error === null ? "Task stream closed." : errorMessage(error),
				}));
			},
		});
	}, [workspaceId, revision]);
	return (
		<Team.Provider
			value={{
				...(workspaceId === state.workspaceId ? state : empty),
				resolved: lookup?.id === sessionId,
				origin,
				refresh: () => retry((n) => n + 1),
			}}
		>
			{children}
		</Team.Provider>
	);
}

function LiveProgress({ sessionId, prompt }: { sessionId: string; prompt: string }) {
	const [preview, setPreview] = useState("");
	useEffect(() => {
		let disposed = false;
		let frame = 0;
		let progress: Progress | null = null;
		let afterSequence = -1;
		let stop = () => {};
		const onItem = ({ event, sequence }: SessionEvent) => {
			if (disposed) return;
			if (sequence !== null) afterSequence = sequence;
			progress = agentProgress(progress, event);
			if (!frame)
				frame = requestAnimationFrame(() => {
					frame = 0;
					setPreview(progress?.text.trim().split("\n").at(-1) ?? "");
				});
		};
		void callDaemon((daemon) => daemon.loadSessionHistory({ sessionId, beforeSequence: null, limit: 16 })).then(
			(page) => {
				if (disposed) return;
				page.forEach(onItem);
				stop = followReattaching<SessionEvent>(
					(handlers) => followDaemon((daemon) => daemon.subscribeSession({ sessionId, afterSequence }), handlers),
					{ onItem, onReattach() {}, onEnd: () => setPreview("") },
				);
			},
			() => {},
		);
		return () => {
			disposed = true;
			cancelAnimationFrame(frame);
			stop();
		};
	}, [sessionId]);
	return (
		<span title={prompt} className="min-w-0 flex-1 truncate text-muted-foreground">
			{preview || prompt}
		</span>
	);
}

export function TeamActivity() {
	const { origin, feed, failure, connected, refresh } = useTeam();
	const sessions = useAppState((s) => s.sessions);
	const [open, setOpen] = useState(true);
	if (!origin) return null;
	if (failure)
		return (
			<button type="button" className="p-2 text-xs text-attention" onClick={refresh}>
				{failure} Retry
			</button>
		);
	const tasks = feed?.tasks ?? [];
	const current = tasks.find((t) => t.id === origin.taskId);
	if (!current) return null;
	const parent = tasks.find((t) => t.id === current.parentId);
	const children = tasks.filter((t) => t.parentId === current.id);
	const running = children.filter((t) => t.status === "running" || t.status === "starting").length;
	return (
		<section aria-label="Agent activity" className="shrink-0 border-b bg-muted/20 px-4 py-2 text-xs">
			<div className="flex items-center gap-2">
				<button
					type="button"
					className="flex min-w-0 items-center gap-2 font-medium"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					<ChevronRight size={13} className={open ? "rotate-90" : ""} />
					{current.team ? "Lead" : (current.role ?? "Agent")} · Attempt {origin.attempt}
				</button>
				{children.length > 0 && (
					<span className="text-muted-foreground">
						{running} running · {children.length} total
					</span>
				)}
				<button
					type="button"
					className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent"
					onClick={() => setPanel({ open: true, tab: "tasks" })}
				>
					<Network size={14} />
					Tasks
				</button>
			</div>
			{open && (
				<div className="max-h-32 overflow-auto">
					{origin.attempt !== current.attempt && (
						<p className="text-muted-foreground">Earlier attempt · showing current team activity</p>
					)}
					{(parent ? [parent, ...children] : children).map((task) => (
						<button
							key={task.id}
							type="button"
							disabled={!task.sessionId || !connected}
							className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60"
							onClick={() =>
								void openTaskSession(
									origin.workspaceId,
									task.executionWorkspaceId ?? origin.workspaceId,
									task.sessionId,
								).catch((error) => toast(errorMessage(error)))
							}
						>
							{task === parent ? (
								<ArrowUpLeft size={14} />
							) : (
								<span className="size-1.5 shrink-0 rounded-full bg-primary" />
							)}
							<span className="shrink-0 capitalize">
								{task === parent ? "Parent" : (task.role ?? "Worker")} · {task.agent}
							</span>
							{task !== parent && task.status === "running" && task.sessionId ? (
								<LiveProgress key={task.sessionId} sessionId={task.sessionId} prompt={task.prompt} />
							) : (
								<span className="flex-1 truncate text-muted-foreground">{task.prompt}</span>
							)}
							<span
								className={
									task.status === "failed"
										? "text-destructive"
										: task.status === "paused"
											? "text-attention"
											: "text-muted-foreground"
								}
							>
								{task.status === "awaitingApproval" ? "Needs approval" : task.status}
								{task.status === "paused" && <ResetNote session={sessions[task.sessionId ?? ""]} />}
							</span>
						</button>
					))}
					{!parent && !children.length && (
						<p className="py-1 text-muted-foreground">
							{current.model} · {current.status}
						</p>
					)}
				</div>
			)}
		</section>
	);
}
