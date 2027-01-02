"use client";
import { threadTitle } from "../lib/threadNavigation.ts";
import { workspaceLabel as shortName } from "../lib/workspaceLabel.ts";

import { useShortcutLabel } from "../lib/shortcutKey.ts";
import { ThreadStart } from "./ThreadStart.tsx";
import { OctopusLogo } from "./OctopusLogo.tsx";
import {
	closeTab,
	copyThread,
	startCurrentThread,
	openDialog,
	renameSession,
	setPanel,
	useAppState,
} from "../lib/store.ts";
import { Input } from "@repo/ui/components/input";
import { Kbd } from "@repo/ui/components/kbd";
import { CopyIcon, PanelLeftIcon, PanelRightIcon, XIcon } from "lucide-react";
import type { AgentSession } from "@repo/contracts/AgentSession";
import { TeamActivity } from "./TeamActivity.tsx";
import dynamic from "next/dynamic";
import { Hint } from "./Hint.tsx";
import { shownPause } from "../lib/limitPause.ts";
import { StatusDot } from "./StatusDot.tsx";
import { Button } from "@repo/ui/components/button";
import { Composer } from "./Composer.tsx";
import { useState } from "react";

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
	const selectedSessionId = useAppState((current) => current.selectedSessionId);
	const session = useAppState((current) =>
		selectedSessionId === null ? undefined : current.sessions[selectedSessionId],
	);
	const chatSessionId = useAppState((current) => current.chat?.sessionId ?? null);
	const panelOpen = useAppState((current) => current.panel.open);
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
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<button
						type="button"
						className="max-w-[32%] truncate text-xs text-muted-foreground hover:text-foreground"
						title="Workspace settings"
						onClick={() => openDialog({ kind: "workspaceSettings", workspaceId: workspace.id })}
					>
						{project.name}
					</button>
					{session && (
						<>
							<span className="text-muted-foreground">/</span>
							<ThreadHeader key={session.id} session={session} />
						</>
					)}
				</div>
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
				<div className="flex min-h-0 flex-1 flex-col">
					{/* Keyed so each chat gets its own timeline (scroll position, measurements, stick-to-end) and composer. */}
					<TeamActivity key={`${session.id}-team`} />
					<OpenChat key={session.id} session={session} workspacePath={project.name} />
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
				key={chat.sessionId}
				chat={chat}
				footer={
					chat.items.length === 0 ? (
						<ThreadStart path={workspacePath} />
					) : session.status === "running" ? (
						<p className="mx-auto max-w-3xl px-6 pb-3 text-xs text-muted-foreground">Working</p>
					) : null
				}
			/>
			<Composer session={session} agent={agent} usage={chat.usage} rateLimit={chat.rateLimit} />
		</>
	);
};

const ThreadHeader = ({ session }: { session: AgentSession }) => {
	const attention = useAppState((s) => s.attention[session.id]);
	const [editing, setEditing] = useState(false);
	return (
		<>
			<StatusDot status={session.status} attention={attention} paused={shownPause(session) !== null} />
			{editing ? (
				<Input
					autoFocus
					defaultValue={session.title ?? ""}
					placeholder={threadTitle(session)}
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
					className="min-w-0 truncate"
					title="Click or press F2 to rename"
					onClick={() => setEditing(true)}
					onKeyDown={(event) => {
						if (event.key === "F2") setEditing(true);
					}}
				>
					{threadTitle(session)}
				</button>
			)}
			{!editing && (
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Duplicate thread"
					title="Duplicate text history in this workspace"
					className="size-4 text-muted-foreground hover:text-foreground"
					onClick={() => void copyThread(session.id)}
				>
					<CopyIcon />
				</Button>
			)}
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label={`Close ${threadTitle(session)}`}
				onClick={() => closeTab(session.id)}
				className="size-4 text-muted-foreground hover:text-foreground"
			>
				<XIcon />
			</Button>
		</>
	);
};
const EmptyWorkspace = ({ name }: { readonly name: string }) => (
	<div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
		<p className="text-muted-foreground">No thread is open in {name}.</p>
		<Button variant="default" onClick={startCurrentThread}>
			Start a thread
			<Kbd className="bg-primary-foreground/15 text-primary-foreground">{useShortcutLabel("T")}</Kbd>
		</Button>
	</div>
);

const Welcome = () => {
	const hasProjects = useAppState((current) => Object.keys(current.projects).length > 0);
	return (
		<section className="flex h-full flex-col items-center justify-center gap-3 bg-background text-center">
			<OctopusLogo className="size-12" />
			<h1 className="text-base font-semibold">{hasProjects ? "Choose a thread" : "Welcome to Octopus"}</h1>
			<p className="max-w-sm text-muted-foreground">
				{hasProjects
					? "Open a thread or start one from a folder in the sidebar."
					: "Add a project folder to start your first thread."}
			</p>
			{hasProjects ? null : (
				<Button variant="default" onClick={() => openDialog({ kind: "newProject" })}>
					Add a project
				</Button>
			)}
		</section>
	);
};
