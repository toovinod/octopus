"use client";
import { useMemo, useState } from "react";
import type { Task, TaskEvent } from "@repo/contracts/TaskRpcs";
import { dependencyLayout, reviewQueue } from "../lib/taskGraph.ts";
import { ResetNote } from "./LimitPauseBar.tsx";
import { useAppState } from "../lib/store.ts";
import { cn } from "@repo/ui/lib/utils";

const dx = 250,
	dy = 122,
	w = 204,
	h = 98;
export function AgentMap({
	tasks,
	events,
	selected,
	choose,
}: {
	tasks: readonly Task[];
	events: readonly TaskEvent[];
	selected: string;
	choose: (id: string) => void;
}) {
	const sessions = useAppState((s) => s.sessions);
	const [view, setView] = useState("Dependencies");
	const { positions, edges, width, height, cyclic } = useMemo(() => dependencyLayout(tasks), [tasks]);
	return (
		<div className="min-w-0 space-y-3">
			<div className="flex flex-wrap items-center gap-2">
				{["Dependencies", "Timeline", "Review queue"].map((label) => (
					<button
						type="button"
						key={label}
						className="rounded-lg px-3 py-2 text-muted-foreground hover:bg-muted aria-pressed:bg-accent aria-pressed:text-foreground"
						aria-pressed={view === label}
						onClick={() => setView(label)}
					>
						{label}
					</button>
				))}
			</div>
			{view === "Review queue" ? (
				<ReviewQueue tasks={tasks} selected={selected} choose={choose} />
			) : view === "Timeline" ? (
				<Parallel tasks={tasks} events={events} choose={choose} />
			) : (
				<>
					<p className="text-muted-foreground">Solid lines show dependencies. Dashed lines show delegation.</p>
					{cyclic && <p role="alert">Some links form a cycle. Check the selected task’s dependencies.</p>}
					<div className="max-h-[65vh] overflow-auto rounded-xl border bg-muted/20">
						<div className="relative" style={{ width: width * dx, height: height * dy }}>
							<svg
								aria-hidden="true"
								width={width * dx}
								height={height * dy}
								className="pointer-events-none absolute inset-0"
							>
								{edges.map(({ from, to, dependency }) => {
									const a = positions.get(from),
										b = positions.get(to);
									if (!a || !b) return null;
									const x = a.column * dx + 20 + w,
										y = a.row * dy + 12 + h / 2,
										u = b.column * dx + 20,
										v = b.row * dy + 12 + h / 2;
									const focus = selected === from || selected === to;
									return (
										<path
											key={JSON.stringify([from, to])}
											fill="none"
											stroke="currentColor"
											className={focus ? "text-primary" : "text-muted-foreground/60"}
											strokeWidth={focus ? 2 : 1.2}
											strokeDasharray={dependency ? undefined : "4 4"}
											d={`M${x} ${y} C${x + 30} ${y},${u - 30} ${v},${u} ${v}`}
										/>
									);
								})}
							</svg>
							{tasks.map((task) => {
								const p = positions.get(task.id);
								if (!p) return null;
								return (
									<button
										key={task.id}
										type="button"
										aria-pressed={task.id === selected}
										onClick={() => choose(task.id)}
										style={{ left: p.column * dx + 20, top: p.row * dy + 12, width: w, height: h }}
										className="absolute flex flex-col justify-between rounded-xl border bg-background p-3 text-left shadow-sm hover:border-primary/60 aria-pressed:border-primary aria-pressed:ring-2 aria-pressed:ring-primary/20"
									>
										<span className="flex w-full justify-between gap-1 capitalize">
											<strong>{task.team ? "Lead" : (task.role ?? "Worker")}</strong>
											<span
												className={cn(
													"truncate",
													task.status === "failed"
														? "text-destructive"
														: task.status === "running"
															? "text-success"
															: task.status === "paused"
																? "text-attention"
																: "text-muted-foreground",
												)}
											>
												{task.status === "awaitingApproval" ? "Approval" : task.status}
											</span>
										</span>
										<span className="line-clamp-2 [overflow-wrap:anywhere]">{task.prompt}</span>
										<span className="w-full truncate text-[11px] text-muted-foreground">
											{task.agent}
											{task.status === "paused" ? (
												<ResetNote session={sessions[task.sessionId ?? ""]} />
											) : (
												` · ${task.model}`
											)}
										</span>
									</button>
								);
							})}
						</div>
					</div>
				</>
			)}
		</div>
	);
}

function Parallel({
	tasks,
	events,
	choose,
}: {
	tasks: readonly Task[];
	events: readonly TaskEvent[];
	choose: (id: string) => void;
}) {
	const spans = new Map<string, { start: number; end: number }>();
	let min = Infinity,
		max = -Infinity;
	for (const event of events) {
		const at = Date.parse(event.at);
		if (!Number.isFinite(at)) continue;
		const span = spans.get(event.taskId);
		spans.set(event.taskId, { start: Math.min(span?.start ?? at, at), end: Math.max(span?.end ?? at, at) });
		min = Math.min(min, at);
		max = Math.max(max, at);
	}
	const range = Math.max(1, max - min);
	return (
		<div>
			<p className="mb-3 text-muted-foreground">
				First to last observed event across attempts · latest {events.length} events
			</p>
			{tasks.map((task) => {
				const span = spans.get(task.id);
				return (
					<button
						key={task.id}
						type="button"
						onClick={() => choose(task.id)}
						className="grid w-full grid-cols-[32%_1fr] items-center gap-3 border-b p-2 text-left hover:bg-muted"
					>
						<span className="truncate">{task.prompt}</span>
						{span ? (
							<span
								className="relative h-5 rounded bg-muted"
								title={`${new Date(span.start).toLocaleString()} – ${new Date(span.end).toLocaleString()}`}
							>
								<span
									className="absolute inset-y-1 min-w-1 rounded bg-primary"
									style={{
										left: `${(100 * (span.start - min)) / range}%`,
										width: `${(100 * (span.end - span.start)) / range}%`,
									}}
								/>
							</span>
						) : (
							<span>No recent events</span>
						)}
					</button>
				);
			})}
		</div>
	);
}

function ReviewQueue({
	tasks,
	selected,
	choose,
}: {
	tasks: readonly Task[];
	selected: string;
	choose: (id: string) => void;
}) {
	const rows = reviewQueue(tasks);
	const pending = rows.filter(({ task }) => !task.worktreeOutcome).length;
	return (
		<section className="space-y-3">
			<h3 className="font-medium">Review and integration · {pending} to inspect</h3>
			<p className="text-muted-foreground">
				Select a worker to check conflicts or integrate committed changes. A finished review may still report issues.
			</p>
			{!rows.length && (
				<p className="rounded-lg border border-dashed p-4">
					Completed implementations in separate worktrees appear here.
				</p>
			)}
			<ol className="max-h-[55vh] space-y-2 overflow-auto">
				{rows.map(({ task, reviews }) => (
					<li key={task.id} className="rounded-xl border p-2">
						<button
							type="button"
							aria-pressed={task.id === selected}
							onClick={() => choose(task.id)}
							className="block w-full rounded-lg p-2 text-left hover:bg-muted aria-pressed:bg-accent"
						>
							<span className="block truncate font-medium">{task.prompt}</span>
							<span className="text-muted-foreground">
								{task.agent} · {task.model} · {task.worktreeOutcome ?? "Check changes"}
							</span>
						</button>
						{reviews.length === 0 ? (
							<p className="px-2 py-1 text-muted-foreground">No linked review</p>
						) : (
							reviews.map((r) => (
								<button
									type="button"
									key={r.id}
									aria-pressed={r.id === selected}
									onClick={() => choose(r.id)}
									className="block w-full truncate rounded-lg px-2 py-1 text-left hover:bg-muted aria-pressed:bg-accent"
								>
									Review · {r.agent} · {r.status} · {r.result || r.prompt}
								</button>
							))
						)}
					</li>
				))}
			</ol>
		</section>
	);
}
