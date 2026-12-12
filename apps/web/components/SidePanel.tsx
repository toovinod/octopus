"use client";

import { NetworkIcon, FileDiffIcon, FolderIcon, GitPullRequestIcon, PlayIcon, TerminalIcon } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/components/tabs";
import { type PanelTab, setPanel, useAppState } from "../lib/store.ts";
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
	{ value: "tasks", label: "Tasks", icon: <NetworkIcon /> },
	{ value: "files", label: "Files", icon: <FolderIcon /> },
	{ value: "terminal", label: "Terminal", icon: <TerminalIcon /> },
	{ value: "run", label: "Run", icon: <PlayIcon /> },
	{ value: "pr", label: "PR", icon: <GitPullRequestIcon /> },
];

const isPanelTab = (value: string): value is PanelTab => TABS.some((tab) => tab.value === value);

// A tab mounts the first time it is opened, so panels nobody looks at load nothing. It then stays mounted, so
// switching keeps terminals, scroll positions and loaded diffs.
export const SidePanel = () => {
	const workspaceId = useAppState((current) => current.selectedWorkspaceId);
	return workspaceId === null ? null : <WorkspaceTabs key={workspaceId} workspaceKey={workspaceId} />;
};

// A visit belongs to one workspace. Switching projects must not attach every previously visited panel.
function WorkspaceTabs({ workspaceKey }: { readonly workspaceKey: string }) {
	const { tab, open } = useAppState((current) => current.panel);
	const [opened, setOpened] = useState<ReadonlySet<PanelTab>>(() => new Set());
	if (open && !opened.has(tab)) setOpened(new Set([...opened, tab]));
	return (
		<Tabs
			value={tab}
			onValueChange={(value) => {
				if (isPanelTab(value)) setPanel({ tab: value });
			}}
			className="h-full gap-0 bg-background"
		>
			<TabsList variant="line" className="h-10 w-full justify-start overflow-x-auto rounded-none border-b px-2">
				{TABS.map((item) => (
					<TabsTrigger key={item.value} value={item.value} className="flex-none gap-1 px-1.5 text-xs">
						{item.icon}
						{item.label}
					</TabsTrigger>
				))}
			</TabsList>
			{TABS.filter((item) => opened.has(item.value)).map((item) => (
				<TabsContent key={item.value} value={item.value} forceMount className="min-h-0 data-[state=inactive]:hidden">
					<PanelBody tab={item.value} workspaceKey={workspaceKey} />
				</TabsContent>
			))}
		</Tabs>
	);
}

const PanelBody = ({ tab, workspaceKey }: { readonly tab: PanelTab; readonly workspaceKey: string }) => {
	const workspace = useAppState((current) => current.workspaces[workspaceKey]);
	const active = useAppState((current) => current.panel.tab === tab);
	const panelOpen = useAppState((current) => current.panel.open);
	if (workspace === undefined) return null;
	switch (tab) {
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
