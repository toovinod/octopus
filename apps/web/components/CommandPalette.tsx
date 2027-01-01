"use client";

import { startCurrentThread, openDialog, selectSession, selectWorkspace, setPanel, useAppState } from "../lib/store.ts";
import {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@repo/ui/components/command";
import { ordinaryWorkspace, threadTitle } from "../lib/threadNavigation.ts";
import { useTheme } from "next-themes";
import { callDaemon } from "../lib/daemonRuntime.ts";
import { useMemo, useEffect, useState } from "react";

interface PaletteCommand {
	readonly id: string;
	readonly group: string;
	readonly label: string;
	readonly detail?: string;
	readonly run: () => void;
}

const useCommands = (): ReadonlyArray<PaletteCommand> => {
	const projects = useAppState((current) => current.projects);
	const workspaces = useAppState((current) => current.workspaces);
	const sessions = useAppState((current) => current.sessions);

	const panelOpen = useAppState((current) => current.panel.open);
	const { resolvedTheme, setTheme } = useTheme();
	const dark = resolvedTheme !== "light";
	return useMemo(() => {
		const active = Object.values(workspaces).filter(
			(workspace) => workspace.status === "active" && ordinaryWorkspace(workspace),
		);
		const workspaceName = (workspaceId: string) => {
			const workspace = workspaces[workspaceId];
			const project = workspace === undefined ? undefined : projects[workspace.projectId];
			return workspace === undefined
				? ""
				: `${project?.name ?? ""} / ${workspace.kind === "inPlace" ? "project folder" : workspace.name}`;
		};
		return [
			{ id: "thread", group: "Actions", label: "New thread", run: startCurrentThread },
			...Object.values(projects)
				.filter((project) => project.kind === "git")
				.map((project) => ({
					id: `workspace:${project.id}`,
					group: "Actions",
					label: `New workspace in ${project.name}`,
					run: () => openDialog({ kind: "newWorkspace", projectId: project.id }),
				})),
			{ id: "project", group: "Actions", label: "Add a project", run: () => openDialog({ kind: "newProject" }) },
			{
				id: "panel",
				group: "Actions",
				label: panelOpen ? "Hide the side panel" : "Show the side panel",
				run: () => setPanel({ open: !panelOpen }),
			},
			{
				id: "theme",
				group: "Actions",
				label: dark ? "Switch to the light theme" : "Switch to the dark theme",
				run: () => setTheme(dark ? "light" : "dark"),
			},
			{
				id: "settings",
				group: "Actions",
				label: "Settings",
				run: () => openDialog({ kind: "settings", tab: "accounts" }),
			},
			...active.map((workspace) => ({
				id: `go:${workspace.id}`,
				group: "Workspaces",
				label: workspaceName(workspace.id),
				detail: workspace.branch,
				run: () => selectWorkspace(workspace.id),
			})),
			...Object.values(sessions)
				.filter(
					(session) =>
						workspaces[session.workspaceId]?.status === "active" && ordinaryWorkspace(workspaces[session.workspaceId]),
				)
				.map((session) => ({
					id: `session:${session.id}`,
					group: "Threads",
					label: threadTitle(session),
					detail: workspaceName(session.workspaceId),
					run: () => selectSession(session.id),
				})),
		];
	}, [projects, workspaces, sessions, panelOpen, dark, setTheme]);
};

const GROUPS = ["Actions", "Workspaces", "Threads"] as const;

export const CommandPalette = () => {
	const open = useAppState((current) => current.dialog?.kind === "palette");
	return (
		<CommandDialog
			open={open}
			onOpenChange={(next) => !next && openDialog(null)}
			title="Search Octopus"
			description="Search threads, workspaces and actions"
			showCloseButton={false}
			className="top-[14%] translate-y-0"
		>
			{open ? <PaletteBody /> : null}
		</CommandDialog>
	);
};

const PaletteBody = () => {
	const commands = useCommands();
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<readonly { sessionId: string; sequence: number; excerpt: string }[]>([]);
	const [status, setStatus] = useState("");
	const sessions = useAppState((s) => s.sessions);
	const workspaces = useAppState((s) => s.workspaces);
	const term = query.trim();
	useEffect(() => {
		setResults([]);
		if (term.length < 2) {
			setStatus("");
			return;
		}
		setStatus("Searching messages…");
		let cancelled = false;
		const timer = setTimeout(() => {
			void callDaemon((d) => d.searchConversations({ query: term })).then(
				(rows) => {
					if (cancelled) return;
					setResults(rows);
					setStatus("");
				},
				() => {
					if (!cancelled) setStatus("Could not search messages. Try again.");
				},
			);
		}, 220);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [term]);
	const run = (command: PaletteCommand) => {
		openDialog(null);
		command.run();
	};
	return (
		<>
			<CommandInput
				maxLength={160}
				value={query}
				onValueChange={setQuery}
				placeholder="Search messages, threads, workspaces and actions"
			/>
			<CommandList>
				<CommandEmpty>{status || "Nothing matches."}</CommandEmpty>
				{GROUPS.map((group) => (
					<CommandGroup key={group} heading={group}>
						{commands
							.filter((command) => command.group === group)
							.map((command) => (
								<CommandItem
									key={command.id}
									value={command.id}
									keywords={[command.label, command.detail ?? ""]}
									onSelect={() => run(command)}
									className="py-1.5"
								>
									<span className="truncate">{command.label}</span>
									{command.detail === undefined ? null : (
										<span className="ml-auto shrink-0 truncate text-xs text-muted-foreground">{command.detail}</span>
									)}
								</CommandItem>
							))}
					</CommandGroup>
				))}
				{results.length > 0 && (
					<CommandGroup heading="Messages" forceMount>
						{results.map((hit) => {
							const session = sessions[hit.sessionId];
							if (!session || !ordinaryWorkspace(workspaces[session.workspaceId])) return null;
							return (
								<CommandItem
									forceMount
									key={`${hit.sessionId}:${hit.sequence}`}
									value={`message:${hit.sessionId}:${hit.sequence}`}
									keywords={[term]}
									onSelect={() => {
										openDialog(null);
										selectSession(hit.sessionId);
									}}
									className="flex-col items-start gap-1"
								>
									<span className="max-w-full truncate text-xs text-muted-foreground">{threadTitle(session)}</span>
									<span className="line-clamp-3 break-words">{hit.excerpt}</span>
								</CommandItem>
							);
						})}
					</CommandGroup>
				)}
			</CommandList>
		</>
	);
};
