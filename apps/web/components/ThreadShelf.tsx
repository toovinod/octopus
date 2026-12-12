"use client";
import { workspaceLabel as shortName } from "../lib/workspaceLabel.ts";
import { Archive, CheckSquare, Pin, PinOff, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import {
	archiveThreads,
	pinThread,
	unpinThread,
	reopenThread,
	selectSession,
	sessionTitle,
	useAppState,
} from "../lib/store.ts";
import { cn } from "@repo/ui/lib/utils";

export function ThreadShelf() {
	const shelf = useAppState((s) => s.shelf);
	const sessions = useAppState((s) => s.sessions);
	const workspaces = useAppState((s) => s.workspaces);
	const active = useAppState((s) => s.selectedSessionId);
	const [archived, setArchived] = useState(false);
	const [selection, setSelection] = useState<string[] | null>(null);
	const [limit, setLimit] = useState(5);
	const groups = useMemo(() => {
		const visible = (id: string) => sessions[id] && workspaces[sessions[id].workspaceId]?.status === "active";
		const exclude = new Set([...shelf.archive, ...shelf.pins]);
		const recent = Object.values(sessions)
			.filter((s) => visible(s.id) && !exclude.has(s.id))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((s) => s.id);
		return { Pinned: shelf.pins.filter(visible), Recent: recent, Archived: shelf.archive.filter(visible) };
	}, [shelf, sessions, workspaces]);
	if (!groups.Pinned.length && !groups.Recent.length && !groups.Archived.length) return null;
	const toggle = (id: string) =>
		setSelection((prev) => (prev?.includes(id) ? prev.filter((x) => x !== id) : [...(prev ?? []), id]));
	return (
		<section className="px-3 pt-2 text-xs" aria-label="Thread library">
			<div className="mb-1 flex items-center gap-1 text-muted-foreground">
				<button
					type="button"
					className="mr-auto rounded px-1 py-1 hover:text-foreground"
					onClick={() => {
						setArchived(!archived);
						setSelection(null);
						setLimit(5);
					}}
				>
					{archived ? "← Threads" : `Archive · ${groups.Archived.length}`}
				</button>
				{!archived && (
					<>
						<button
							type="button"
							title="Reopen last closed thread"
							disabled={!shelf.closed.some((id) => sessions[id])}
							className="rounded p-1 hover:bg-accent disabled:opacity-40"
							onClick={reopenThread}
						>
							<RotateCcw size={14} />
						</button>
						<button
							type="button"
							title="Select threads"
							aria-pressed={!!selection}
							className="rounded p-1 hover:bg-accent aria-pressed:text-primary"
							onClick={() => setSelection(selection ? null : [])}
						>
							<CheckSquare size={14} />
						</button>
					</>
				)}
			</div>
			{selection && (
				<button
					type="button"
					className="flex w-full items-center gap-2 rounded bg-accent p-2 disabled:opacity-60"
					disabled={!selection.length}
					onClick={() => {
						archiveThreads(selection);
						setSelection(null);
					}}
				>
					<Archive size={13} />
					Archive selected ({selection.length})
				</button>
			)}
			{Object.entries(groups).map(([name, ids]) => {
				if (archived !== (name === "Archived") || (!ids.length && !archived)) return null;
				const pinned = name === "Pinned";
				return (
					<div key={name}>
						<h3 className="px-1 py-2 font-medium text-muted-foreground">{name}</h3>
						{!ids.length && <p className="px-1 text-muted-foreground">No archived threads</p>}
						{ids.slice(0, pinned ? ids.length : limit).map((id) => {
							const session = sessions[id];
							if (!session) return null;
							const busy = session.status === "running" || session.status === "awaitingApproval";
							const title = sessionTitle(session);
							return (
								<div
									key={id}
									className={cn(
										"group/thread flex items-center rounded-lg px-1 hover:bg-sidebar-accent",
										active === id && "bg-sidebar-accent",
									)}
								>
									<button
										type="button"
										draggable={!archived && !selection}
										onDragStart={(e) => e.dataTransfer.setData("application/x-octopus-thread", id)}
										onDragOver={(e) => {
											if (pinned) e.preventDefault();
										}}
										onDrop={(e) => {
											if (pinned) {
												e.preventDefault();
												pinThread(e.dataTransfer.getData("application/x-octopus-thread"), id);
											}
										}}
										disabled={!!selection && busy}
										onClick={() => (selection ? toggle(id) : selectSession(id))}
										aria-pressed={selection ? selection.includes(id) : undefined}
										title={archived ? "Restore and open" : busy ? session.status : title}
										className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left disabled:opacity-40"
									>
										{selection && <span>{selection.includes(id) ? "☑" : "☐"}</span>}
										{shelf.unread.includes(id) && (
											<span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />
										)}
										<span className="min-w-0 flex-1">
											<span className="block truncate">{title}</span>
											<span className="block truncate text-[11px] text-muted-foreground">
												{shortName(workspaces[session.workspaceId]?.name ?? "")} ·{" "}
												{busy ? session.status : session.agent}
											</span>
										</span>
									</button>
									{!selection && !archived && (
										<button
											type="button"
											aria-label={`${pinned ? "Unpin" : "Pin"} ${title}`}
											onClick={() => (pinned ? unpinThread(id) : pinThread(id))}
											className="rounded p-1 opacity-0 hover:bg-background focus-visible:opacity-100 group-hover/thread:opacity-100"
										>
											{pinned ? <PinOff size={13} /> : <Pin size={13} />}
										</button>
									)}
								</div>
							);
						})}
						{!pinned && ids.length > limit && (
							<button
								type="button"
								className="px-1 py-1 text-muted-foreground hover:text-foreground"
								onClick={() => setLimit(limit + 20)}
							>
								Show more
							</button>
						)}
					</div>
				);
			})}
		</section>
	);
}
