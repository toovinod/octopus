"use client";
import { workspaceLabel as shortName } from "../lib/workspaceLabel.ts";

import { useShortcutLabel } from "../lib/shortcutKey.ts";
import { ThreadStart } from "./ThreadStart.tsx";
import { OctopusLogo } from "./OctopusLogo.tsx";
import {
	closeTab,
	copyThread,
	newChat,
	openDialog,
	renameSession,
	selectSession,
	sessionTitle,
	setPanel,
	useAppState,
	workspaceTabs,
} from "../lib/store.ts";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@repo/ui/components/dropdown-menu";
import { Input } from "@repo/ui/components/input";
import { Kbd } from "@repo/ui/components/kbd";
import { CopyIcon, PanelLeftIcon, PanelRightIcon, PlusIcon, XIcon } from "lucide-react";
import type { AgentSession } from "@repo/contracts/AgentSession";
import { TeamActivity } from "./TeamActivity.tsx";
import dynamic from "next/dynamic";
import { Hint } from "./Hint.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { Button } from "@repo/ui/components/button";
import { Composer } from "./Composer.tsx";
import { memo, useCallback, useMemo, useState } from "react";
import { cn } from "@repo/ui/lib/utils";

// Keep the Markdown parser and timeline virtualizer off the connection screen's startup path.
const ChatTimeline = dynamic(() => import("./ChatTimeline.tsx").then((module) => module.ChatTimeline), {
	loading: () => (
		<div role="status" className="flex-1 p-4 text-sm text-muted-foreground">
			Loading conversation…
		</div>
	),
});

export const ChatView = ({
	navigationOpen,
	toggleNavigation,
}: {
	navigationOpen: boolean;
	toggleNavigation: () => void;
}) => {
	const navigationButton = (
		<Hint label={navigationOpen ? "Hide threads" : "Show threads"}>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="Toggle threads"
				aria-pressed={navigationOpen}
				aria-keyshortcuts="Meta+B Control+B"
				onClick={toggleNavigation}
			>
				<PanelLeftIcon />
			</Button>
		</Hint>
	);
	const workspaceId = useAppState((current) => current.selectedWorkspaceId);
	const workspace = useAppState((current) => (workspaceId === null ? undefined : current.workspaces[workspaceId]));
	const project = useAppState((current) =>
		workspace === undefined ? undefined : current.projects[workspace.projectId],
	);
	// The tab list as one string, so this view re-renders when tabs open, close or reorder, not when a session's
	// status changes or the open chat streams. Each tab reads its own session.
	const tabIds = useAppState((current) =>
		workspaceId === null
			? ""
			: workspaceTabs(current.sessions, current.closedTabs, workspaceId)
					.map((tab) => tab.id)
					.join(" "),
	);
	const selectedSessionId = useAppState((current) => current.selectedSessionId);
	const session = useAppState((current) =>
		selectedSessionId === null ? undefined : current.sessions[selectedSessionId],
	);
	const chatSessionId = useAppState((current) => current.chat?.sessionId ?? null);
	const panelOpen = useAppState((current) => current.panel.open);
	const tabs = useMemo(() => (tabIds === "" ? [] : tabIds.split(" ")), [tabIds]);
	// Arrow keys move between tabs, as in any tab list.
	const moveTab = useCallback(
		(from: string, step: number) => {
			const next = tabs[(tabs.indexOf(from) + step + tabs.length) % tabs.length];
			if (next === undefined) return;
			selectSession(next);
			document.getElementById(chatTabId(next))?.focus();
		},
		[tabs],
	);

	if (workspace === undefined || project === undefined) {
		return (
			<div className="relative h-full">
				<div className="absolute top-1 left-2 z-10">{navigationButton}</div>
				<Welcome />
			</div>
		);
	}

	return (
		<section className="flex h-full min-w-0 flex-col bg-background">
			<header className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
				{navigationButton}
				<div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto" role="tablist" aria-label="Chats">
					{tabs.map((tabId) => (
						<ChatTab key={tabId} sessionId={tabId} selected={tabId === selectedSessionId} onMove={moveTab} />
					))}
					<NewChatMenu />
				</div>
				<span className="hidden truncate px-2 text-xs text-muted-foreground/60 lg:block">
					{project.name} / {shortName(workspace.branch)}
				</span>
				<Hint label={panelOpen ? "Hide the side panel" : "Show the side panel"}>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Toggle the side panel"
						aria-pressed={panelOpen}
						onClick={() => setPanel({ open: !panelOpen })}
					>
						<PanelRightIcon />
					</Button>
				</Hint>
			</header>
			{session === undefined || chatSessionId !== session.id ? (
				<EmptyWorkspace name={workspace.kind === "inPlace" ? project.name : shortName(workspace.name)} />
			) : (
				<div
					id={CHAT_PANEL_ID}
					role="tabpanel"
					aria-labelledby={chatTabId(session.id)}
					className="flex min-h-0 flex-1 flex-col"
				>
					{/* Keyed so each chat gets its own timeline (scroll position, measurements, stick-to-end) and composer. */}
					<TeamActivity key={`${session.id}-team`} />
					<OpenChat key={session.id} session={session} workspacePath={workspace.path} />
				</div>
			)}
		</section>
	);
};

// The only part of the view that re-renders on every streamed frame.
const OpenChat = ({ session, workspacePath }: { readonly session: AgentSession; readonly workspacePath: string }) => {
	const chat = useAppState((current) => current.chat);
	const agent = useAppState((current) => current.agents.find((info) => info.kind === session.agent));
	if (chat === null) return null;
	return (
		<>
			<ChatTimeline
				chat={chat}
				footer={
					chat.items.length === 0 ? (
						<ThreadStart provider={session.agent === "claude" ? "Claude Code" : "Codex"} path={workspacePath} />
					) : session.status === "running" ? (
						<p className="mx-auto max-w-3xl px-6 pb-3 text-xs text-muted-foreground">Working</p>
					) : null
				}
			/>
			<Composer session={session} agent={agent} usage={chat.usage} rateLimit={chat.rateLimit} />
		</>
	);
};

const CHAT_PANEL_ID = "chat-panel";
const chatTabId = (sessionId: string) => `chat-tab-${sessionId}`;

const ChatTab = memo(
	({
		sessionId,
		selected,
		onMove,
	}: {
		readonly sessionId: string;
		readonly selected: boolean;
		readonly onMove: (from: string, step: number) => void;
	}) => {
		const session = useAppState((current) => current.sessions[sessionId]);
		const attention = useAppState((current) => current.attention[sessionId]);
		const [editing, setEditing] = useState(false);
		if (session === undefined) return null;
		return (
			<div
				className={cn(
					"group flex h-7 max-w-48 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2.5 text-xs",
					selected ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
				)}
			>
				<StatusDot status={session.status} attention={attention} />
				{editing ? (
					<Input
						autoFocus
						defaultValue={session.title ?? ""}
						placeholder={sessionTitle(session)}
						aria-label="Chat name"
						className="h-5 w-28 rounded-sm border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
						onBlur={(event) => {
							setEditing(false);
							if (event.target.value !== (session.title ?? "")) void renameSession(session.id, event.target.value);
						}}
						onKeyDown={(event) => {
							if (event.key === "Enter") event.currentTarget.blur();
							if (event.key === "Escape") setEditing(false);
						}}
					/>
				) : (
					<button
						type="button"
						role="tab"
						id={chatTabId(session.id)}
						aria-selected={selected}
						aria-controls={selected ? CHAT_PANEL_ID : undefined}
						tabIndex={selected ? 0 : -1}
						className="min-w-0 truncate"
						title="Double-click or press F2 to rename"
						onClick={() => selectSession(session.id)}
						onDoubleClick={() => setEditing(true)}
						onKeyDown={(event) => {
							if (event.key === "F2") setEditing(true);
							if (event.key === "ArrowRight") onMove(session.id, 1);
							if (event.key === "ArrowLeft") onMove(session.id, -1);
						}}
					>
						{sessionTitle(session)}
					</button>
				)}
				{selected && !editing && (
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label="Duplicate thread"
						title="Duplicate text history in this workspace"
						className="size-4 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
						onClick={() => void copyThread(session.id)}
					>
						<CopyIcon />
					</Button>
				)}
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={`Close ${sessionTitle(session)}`}
					onClick={() => closeTab(session.id)}
					className="size-4 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
				>
					<XIcon />
				</Button>
			</div>
		);
	},
);

const NewChatMenu = () => {
	const agents = useAppState((current) => current.agents);
	const shortcut = useShortcutLabel("T");
	return (
		<DropdownMenu>
			<Hint label={`New chat (${shortcut})`}>
				<DropdownMenuTrigger asChild>
					<Button variant="ghost" size="icon-sm" aria-label="New chat">
						<PlusIcon />
					</Button>
				</DropdownMenuTrigger>
			</Hint>
			<DropdownMenuContent align="start">
				<DropdownMenuLabel className="text-xs text-muted-foreground">New chat with</DropdownMenuLabel>
				{agents.map((agent) => (
					<DropdownMenuItem key={agent.kind} onSelect={() => void newChat(undefined, agent.kind)}>
						<span className="flex-1">{agent.kind === "claude" ? "Claude Code" : "Codex"}</span>
						{agent.availability.status === "ready" ? null : <span className="text-xs text-attention">Set up</span>}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
};

const EmptyWorkspace = ({ name }: { readonly name: string }) => (
	<div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
		<p className="text-muted-foreground">No chat is open in {name}.</p>
		<Button variant="default" onClick={() => void newChat()}>
			Start a chat
			<Kbd className="bg-primary-foreground/15 text-primary-foreground">{useShortcutLabel("T")}</Kbd>
		</Button>
	</div>
);

const Welcome = () => {
	const hasProjects = useAppState((current) => Object.keys(current.projects).length > 0);
	return (
		<section className="flex h-full flex-col items-center justify-center gap-3 bg-background text-center">
			<OctopusLogo className="size-12" />
			<h1 className="text-base font-semibold">{hasProjects ? "Pick a workspace" : "Welcome to Octopus"}</h1>
			<p className="max-w-sm text-muted-foreground">
				{hasProjects
					? "Choose a workspace in the sidebar, or create one to give an agent its own branch."
					: "Add a project folder. Each workspace gets its own branch, and any number of agents can work in it."}
			</p>
			{hasProjects ? null : (
				<Button variant="default" onClick={() => openDialog({ kind: "newProject" })}>
					Add a project
				</Button>
			)}
		</section>
	);
};
