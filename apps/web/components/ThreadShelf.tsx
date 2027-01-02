"use client";
import { ordinaryWorkspace, threadTitle } from "../lib/threadNavigation.ts";
import { shownPause } from "../lib/limitPause.ts";
import { StatusDot } from "./StatusDot.tsx";
import { Archive, CheckSquare, Clock3, Folders, Pin, PinOff, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import { archiveThreads, pinThread, unpinThread, reopenThread, selectSession, useAppState } from "../lib/store.ts";
import { cn } from "@repo/ui/lib/utils";

const views = [
	["Folders", Folders],
	["Recent", Clock3],
	["Archive", Archive],
] as const;

export function ThreadShelf({
	children,
}: {
	children: (threads: (projectId: string) => React.ReactNode) => React.ReactNode;
}) {
	const shelf = useAppState((s) => s.shelf);
	const sessions = useAppState((s) => s.sessions);
	const workspaces = useAppState((s) => s.workspaces);
	const active = useAppState((s) => s.selectedSessionId);
	const [view, setView] = useState<"Folders" | "Recent" | "Archive">("Folders");
	const archived = view === "Archive";
	const projects = useAppState((s) => s.projects);
	const attention = useAppState((s) => s.attention);
	const [selection, setSelection] = useState<string[] | null>(null);
	const [limit, setLimit] = useState(5);
	const groups = useMemo(() => {
		const visible = (id: string) => {
			const session = sessions[id];
			const w = session && workspaces[session.workspaceId];
			return w?.status === "active" && ordinaryWorkspace(w);
		};
		const exclude = new Set([...shelf.archive, ...shelf.pins]);
		const recent = Object.values(sessions)
			.filter((s) => visible(s.id) && !exclude.has(s.id))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((s) => s.id);
		return { Pinned: shelf.pins.filter(visible), Recent: recent, Archived: shelf.archive.filter(visible) };
	}, [shelf, sessions, workspaces]);
	const toggle = (id: string) =>
		setSelection((prev) => (prev?.includes(id) ? prev.filter((x) => x !== id) : [...(prev ?? []), id]));
	const list = archived ? groups.Archived : groups.Recent;
	const byFolder = new Map<string, string[]>();
	for (const id of groups.Recent) {
		const session = sessions[id];
		const folder = session && workspaces[session.workspaceId]?.projectId;
		if (folder) {
			const ids = byFolder.get(folder) ?? [];
			ids.push(id);
			byFolder.set(folder, ids);
		}
	}
	const rows = (ids: string[], pinned: boolean) =>
		ids.map((id) => {
			const session = sessions[id];
			if (!session) return null;
			const busy = session.status === "running" || session.status === "awaitingApproval";
			const title = threadTitle(session);
			return (
				<li
					key={id}
					className={cn(
						"group/thread flex items-center rounded-lg px-1 hover:bg-sidebar-accent",
						active === id && "bg-sidebar-accent",
					)}
				>
					<button
						type="button"
						aria-current={active === id ? "page" : undefined}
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
							{(pinned || view !== "Folders") && (
								<span className="block truncate text-[11px] text-muted-foreground">
									{projects[workspaces[session.workspaceId]?.projectId ?? ""]?.name}
								</span>
							)}
						</span>
						<StatusDot status={session.status} attention={attention[id]} paused={shownPause(session) !== null} />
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
				</li>
			);
		});
	return (
		<section className="@container min-w-0 px-2 pt-2 text-xs" aria-label="Thread library">
			<div className="mb-2 flex items-center gap-1 text-muted-foreground">
				{views.map(([name, Icon]) => (
					<button
						type="button"
						key={name}
						title={name}
						aria-label={name}
						aria-pressed={view === name}
						className="flex h-7 items-center justify-center rounded-md px-1.5 py-1 hover:text-foreground aria-pressed:bg-sidebar-accent aria-pressed:text-foreground"
						onClick={() => {
							setView(name);
							setSelection(null);
							setLimit(5);
						}}
					>
						<Icon size={15} className="@[20em]:hidden" aria-hidden="true" />
						<span className="hidden @[20em]:inline">{name}</span>
					</button>
				))}
				<span className="flex-1" />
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
			{!archived && groups.Pinned.length > 0 && (
				<>
					<h3 className="px-2 py-1 text-muted-foreground">Pinned</h3>
					<ul>{rows(groups.Pinned, true)}</ul>
				</>
			)}
			{view === "Folders" ? (
				children((projectId) => <>{rows(byFolder.get(projectId) ?? [], false)}</>)
			) : (
				<>
					<ul>{rows(list.slice(0, limit), false)}</ul>
					{!list.length && <p className="p-2 text-muted-foreground">No {archived ? "archived" : "recent"} threads</p>}
					{list.length > limit && (
						<button type="button" className="p-2" onClick={() => setLimit(limit + 20)}>
							Show more
						</button>
					)}
				</>
			)}
		</section>
	);
}
