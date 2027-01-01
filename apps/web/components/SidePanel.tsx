"use client";

import {
	NetworkIcon,
	ArrowLeft,
	ChevronRight,
	GitBranch,
	Laptop,
	FileDiffIcon,
	FolderIcon,
	GitPullRequestIcon,
	PlayIcon,
	TerminalIcon,
} from "lucide-react";
import { Button } from "@repo/ui/components/button";
import { initializeGit, isFolderWorkspace, type PanelTab, setPanel, useAppState } from "../lib/store.ts";
import { errorMessage } from "../lib/daemonRuntime.ts";
import type { Project } from "@repo/contracts/Project";
import { useState } from "react";

import dynamic from "next/dynamic";
const loading = () => (
	<p role="status" className="p-4 text-xs text-muted-foreground">
		Loading panel…
	</p>
);
const TaskPanel = dynamic(() => import("./TaskPanel.tsx").then((module) => module.TaskPanel), { loading });
const PullRequestPanel = dynamic(() => import("./PullRequestPanel.tsx").then((module) => module.PullRequestPanel), {
	loading,
});
const TerminalPanel = dynamic(() => import("./TerminalPanel.tsx").then((module) => module.TerminalPanel), { loading });
const FileBrowser = dynamic(() => import("./FileBrowser.tsx").then((module) => module.FileBrowser), { loading });
const RunPanel = dynamic(() => import("./RunPanel.tsx").then((module) => module.RunPanel), { loading });
const DiffView = dynamic(() => import("./DiffView.tsx").then((module) => module.DiffView), { loading });

const TABS: ReadonlyArray<{ readonly value: PanelTab; readonly label: string; readonly icon: React.ReactNode }> = [
	{ value: "diff", label: "Diff", icon: <FileDiffIcon /> },
	{ value: "tasks", label: "Agents", icon: <NetworkIcon /> },
	{ value: "files", label: "Files", icon: <FolderIcon /> },
	{ value: "terminal", label: "Terminal", icon: <TerminalIcon /> },
	{ value: "run", label: "Project scripts", icon: <PlayIcon /> },
	{ value: "pr", label: "Pull request", icon: <GitPullRequestIcon /> },
];
const FOLDER_TABS = TABS.filter((item) => item.value !== "diff" && item.value !== "pr");

// A tab mounts the first time it is opened, so panels nobody looks at load nothing. It then stays mounted, so
// switching keeps terminals, scroll positions and loaded diffs.
export const SidePanel = () => {
	const workspaceId = useAppState((current) => current.selectedWorkspaceId);
	return workspaceId === null ? null : <WorkspaceTabs key={workspaceId} workspaceKey={workspaceId} />;
};

// A visit belongs to one workspace. Switching projects must not attach every previously visited panel.
function WorkspaceTabs({ workspaceKey }: { readonly workspaceKey: string }) {
	const panel = useAppState((current) => current.panel);
	const folder = useAppState((current) => isFolderWorkspace(current, workspaceKey));
	const tabs = folder ? FOLDER_TABS : TABS;
	// The chosen tab carries over between workspaces, and this one may not have it.
	const tab = tabs.some((item) => item.value === panel.tab) ? panel.tab : "home";
	const open = panel.open;
	const [opened, setOpened] = useState<ReadonlySet<PanelTab>>(() => new Set());
	const workspace = useAppState((s) => s.workspaces[workspaceKey]);
	const project = useAppState((s) => s.projects[workspace?.projectId ?? ""]);
	if (open && tab !== "home" && !opened.has(tab)) setOpened(new Set([...opened, tab]));
	if (!workspace) return null;
	const current = tabs.find((item) => item.value === tab);
	return (
		<aside className="flex h-full min-w-0 flex-col bg-background" aria-label="Workspace tools">
			{current ? (
				<header className="flex h-10 shrink-0 items-center gap-2 border-b px-2 text-xs font-medium">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Back to workspace tools"
						onClick={() => setPanel({ tab: "home" })}
					>
						<ArrowLeft />
					</Button>
					{current.label}
					<span className="ml-auto truncate text-muted-foreground">{workspace.branch}</span>
				</header>
			) : (
				<div className="flex h-full flex-col overflow-auto px-5 py-4">
					<div className="flex items-center gap-2 text-sm font-medium">
						<Laptop size={16} />
						This Mac
					</div>
					<div title={workspace.path} className="mt-1 truncate text-xs text-muted-foreground">
						{workspace.path}
					</div>
					{folder && <p className="mt-3 text-xs text-muted-foreground">No Git</p>}
					{workspace.branch && (
						<div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
							<GitBranch size={14} />
							<span className="truncate">{workspace.branch}</span>
						</div>
					)}
					<nav className="my-auto py-8" aria-label="Open a tool">
						<h2 className="mb-2 px-2 text-xs font-medium text-muted-foreground">Open a tool</h2>
						{tabs.map((item) => (
							<Button
								key={item.value}
								variant="ghost"
								className="w-full justify-start gap-3 px-2 font-normal"
								onClick={() => setPanel({ tab: item.value })}
							>
								{item.icon}
								{item.label}
								<ChevronRight className="ml-auto text-muted-foreground" />
							</Button>
						))}
						{folder && project && <InitializeGit project={project} />}
					</nav>
				</div>
			)}
			{tabs
				.filter((item) => opened.has(item.value))
				.map((item) => (
					<div key={item.value} hidden={tab !== item.value} className="min-h-0 flex-1">
						<PanelBody tab={item.value} workspaceKey={workspaceKey} />
					</div>
				))}
		</aside>
	);
}

const InitializeGit = ({ project }: { readonly project: Project }) => {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<div className="mt-3 flex flex-col items-start gap-2 rounded-lg border p-2.5 text-xs text-muted-foreground">
			<p>Changes and pull requests need Git.</p>
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
			<Button
				variant="secondary"
				size="sm"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError(null);
					await initializeGit(project).catch((failure: unknown) => setError(errorMessage(failure)));
					setBusy(false);
				}}
			>
				Initialize Git
			</Button>
		</div>
	);
};

const PanelBody = ({ tab, workspaceKey }: { readonly tab: PanelTab; readonly workspaceKey: string }) => {
	const workspace = useAppState((current) => current.workspaces[workspaceKey]);
	const active = useAppState((current) => current.panel.tab === tab);
	const panelOpen = useAppState((current) => current.panel.open);
	if (workspace === undefined) return null;
	switch (tab) {
		case "home":
			return null;
		case "tasks":
			return <TaskPanel key={workspace.id} workspaceId={workspace.id} visible={active && panelOpen} />;
		case "diff":
			return <DiffView key={workspace.id} workspace={workspace} visible={active && panelOpen} />;
		case "files":
			return <FileBrowser key={workspace.id} workspace={workspace} />;
		case "terminal":
			return <TerminalPanel key={workspace.id} workspace={workspace} visible={active && panelOpen} />;
		case "run":
			return <RunPanel key={workspace.id} workspace={workspace} />;
		case "pr":
			return <PullRequestPanel key={workspace.id} workspace={workspace} visible={active && panelOpen} />;
	}
};
