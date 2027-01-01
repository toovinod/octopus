"use client";
import { workspaceLabel as shortName } from "../lib/workspaceLabel.ts";

import { ordinaryWorkspace } from "../lib/threadNavigation.ts";
import { ThreadShelf } from "./ThreadShelf.tsx";
import { useShortcutLabel } from "../lib/shortcutKey.ts";
import {
	Sidebar as SidebarRoot,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupAction,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuAction,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMenuSub,
	SidebarMenuSubButton,
	SidebarMenuSubItem,
} from "@repo/ui/components/sidebar";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/components/dropdown-menu";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@repo/ui/components/context-menu";
import {
	ChevronRightIcon,
	FolderPlusIcon,
	MoreHorizontalIcon,
	PlusIcon,
	RotateCcwIcon,
	SearchIcon,
	DownloadIcon,
	SettingsIcon,
	SquarePenIcon,
} from "lucide-react";
import { errorMessage } from "../lib/daemonRuntime.ts";
import {
	startFolderThread,
	toast,
	startCurrentThread,
	openDialog,
	selectWorkspace,
	unarchiveWorkspace,
	useAppState,
} from "../lib/store.ts";
import type { Workspace } from "@repo/contracts/Workspace";
import type { Project } from "@repo/contracts/Project";
import { Kbd } from "@repo/ui/components/kbd";
import { cn } from "@repo/ui/lib/utils";
import { useState } from "react";
import { Hint } from "./Hint.tsx";

export const Sidebar = () => {
	const projects = useAppState((current) => current.projects);
	const workspaces = useAppState((current) => current.workspaces);
	const folders = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
	const active = Object.values(workspaces).filter((w) => ordinaryWorkspace(w) && w.status === "active");
	const startThread = (projectId: string) => {
		void startFolderThread(projectId).catch((failure: unknown) => toast(errorMessage(failure)));
	};
	return (
		<SidebarRoot collapsible="none" className="w-full">
			<SidebarHeader className="pt-3">
				<SidebarMenu className="gap-0.5">
					<SidebarAction icon={<SquarePenIcon />} label="New thread" shortcut="T" onClick={startCurrentThread} />
					<SidebarAction
						icon={<SearchIcon />}
						label="Search"
						shortcut="K"
						onClick={() => openDialog({ kind: "palette" })}
					/>
				</SidebarMenu>
			</SidebarHeader>
			<SidebarContent className="overflow-x-hidden">
				<ThreadShelf>
					{(threads) => (
						<SidebarGroup>
							<SidebarGroupLabel>Folders</SidebarGroupLabel>
							<Hint label="Add a project">
								<SidebarGroupAction aria-label="Add a project" onClick={() => openDialog({ kind: "newProject" })}>
									<FolderPlusIcon />
								</SidebarGroupAction>
							</Hint>
							<SidebarGroupContent>
								<SidebarMenu className="gap-0.5">
									{folders.length === 0 ? (
										<p className="px-2 py-1 text-xs text-muted-foreground">Add a project folder to start.</p>
									) : (
										folders.map((project) => (
											<ProjectNode
												startThread={startThread}
												key={project.id}
												project={project}
												workspaces={active.filter((w) => w.projectId === project.id)}
												archived={Object.values(workspaces).filter(
													(w) => w.projectId === project.id && w.status === "archived" && ordinaryWorkspace(w),
												)}
											>
												{threads(project.id)}
											</ProjectNode>
										))
									)}
								</SidebarMenu>
							</SidebarGroupContent>
						</SidebarGroup>
					)}
				</ThreadShelf>
			</SidebarContent>
			<SidebarFooter className="flex-row items-center border-t border-sidebar-border">
				<SidebarMenu>
					<SidebarAction
						icon={<SettingsIcon />}
						label="Settings"
						shortcut=","
						onClick={() => openDialog({ kind: "settings", tab: "accounts" })}
					/>
				</SidebarMenu>
				<button
					type="button"
					title="Updates"
					aria-label="Updates"
					className="rounded-lg p-2 text-muted-foreground hover:bg-accent"
					onClick={() => openDialog({ kind: "settings", tab: "updates" })}
				>
					<DownloadIcon size={15} />
				</button>
			</SidebarFooter>
		</SidebarRoot>
	);
};

const SidebarAction = ({
	icon,
	label,
	shortcut,
	onClick,
}: {
	readonly icon: React.ReactNode;
	readonly label: string;
	readonly shortcut: string;
	readonly onClick: () => void;
}) => (
	<SidebarMenuItem>
		<SidebarMenuButton size="sm" onClick={onClick} className="text-muted-foreground">
			{icon}
			<span className="flex-1">{label}</span>
			<Kbd className="bg-transparent opacity-0 group-hover/menu-item:opacity-100">{useShortcutLabel(shortcut)}</Kbd>
		</SidebarMenuButton>
	</SidebarMenuItem>
);

const ProjectMenuItems = ({
	project,
	workspaces,
	Item,
	Separator,
}: {
	readonly project: Project;
	readonly workspaces: readonly Workspace[];
	readonly Item: typeof DropdownMenuItem | typeof ContextMenuItem;
	readonly Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator;
}) => (
	<>
		{project.kind === "git" && (
			<Item onSelect={() => openDialog({ kind: "newWorkspace", projectId: project.id })}>New workspace…</Item>
		)}
		{workspaces.map((w) => (
			<Item key={w.id} onSelect={() => selectWorkspace(w.id)}>
				Open {workspaceLabel(w)}
			</Item>
		))}
		{workspaces.map((w) => (
			<Item key={w.id} onSelect={() => openDialog({ kind: "workspaceSettings", workspaceId: w.id })}>
				{workspaceLabel(w)} settings…
			</Item>
		))}
		<Separator />
		<Item variant="destructive" onSelect={() => openDialog({ kind: "removeProject", projectId: project.id })}>
			Remove from Octopus
		</Item>
	</>
);

const ProjectNode = ({
	project,
	workspaces,
	archived,
	startThread,
	children,
}: {
	readonly project: Project;
	readonly workspaces: readonly Workspace[];
	readonly startThread: (projectId: string) => void;
	readonly children: React.ReactNode;
	readonly archived: ReadonlyArray<Workspace>;
}) => {
	const [open, setOpen] = useState(true);
	return (
		<SidebarMenuItem>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<SidebarMenuButton
						size="sm"
						onClick={() => setOpen(!open)}
						aria-expanded={open}
						className="pr-14 font-medium"
					>
						<ChevronRightIcon className={cn("text-muted-foreground transition-transform", open && "rotate-90")} />
						<span>{project.name}</span>
					</SidebarMenuButton>
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ProjectMenuItems
						workspaces={workspaces}
						project={project}
						Item={ContextMenuItem}
						Separator={ContextMenuSeparator}
					/>
				</ContextMenuContent>
			</ContextMenu>
			<Hint label="New thread">
				<SidebarMenuAction
					showOnHover
					className="right-7"
					aria-label={`New thread in ${project.name}`}
					onClick={() => {
						setOpen(true);
						startThread(project.id);
					}}
				>
					<PlusIcon />
				</SidebarMenuAction>
			</Hint>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<SidebarMenuAction showOnHover aria-label={`${project.name} options`}>
						<MoreHorizontalIcon />
					</SidebarMenuAction>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start">
					<ProjectMenuItems
						workspaces={workspaces}
						project={project}
						Item={DropdownMenuItem}
						Separator={DropdownMenuSeparator}
					/>
				</DropdownMenuContent>
			</DropdownMenu>
			{open ? (
				<SidebarMenuSub className="mr-0 gap-0.5 pr-0">
					{children}
					{archived.length > 0 && <ArchivedNode archived={archived} />}
				</SidebarMenuSub>
			) : null}
		</SidebarMenuItem>
	);
};

const workspaceLabel = (workspace: Workspace) =>
	workspace.kind === "inPlace" ? "Project folder" : shortName(workspace.name);

// Archived workspaces stay out of the way, collapsed under their project, until one is restored.
const ArchivedNode = ({ archived }: { readonly archived: ReadonlyArray<Workspace> }) => {
	const [open, setOpen] = useState(false);
	const [restoring, setRestoring] = useState<string | null>(null);
	const restore = async (workspaceId: string) => {
		setRestoring(workspaceId);
		await unarchiveWorkspace(workspaceId);
		setRestoring(null);
	};
	return (
		<SidebarMenuSubItem>
			<SidebarMenuSubButton asChild size="sm" className="w-full text-muted-foreground">
				<button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
					<ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} />
					<span>Archived ({archived.length})</span>
				</button>
			</SidebarMenuSubButton>
			{open ? (
				<SidebarMenuSub className="mr-0 gap-0.5 pr-0">
					{archived.map((workspace) => (
						<SidebarMenuSubItem key={workspace.id}>
							<ContextMenu>
								<ContextMenuTrigger asChild>
									<SidebarMenuSubButton asChild size="sm" className="w-full pr-7 text-muted-foreground">
										<button
											type="button"
											disabled={restoring !== null}
											onClick={() => void restore(workspace.id)}
											title="Restore this workspace"
										>
											<span className="truncate">{workspaceLabel(workspace)}</span>
										</button>
									</SidebarMenuSubButton>
								</ContextMenuTrigger>
								<ContextMenuContent>
									<ContextMenuItem onSelect={() => void restore(workspace.id)}>Restore</ContextMenuItem>
								</ContextMenuContent>
							</ContextMenu>
							<Hint label="Restore">
								<SidebarMenuAction
									showOnHover
									className="top-0.5"
									aria-label={`Restore ${workspaceLabel(workspace)}`}
									disabled={restoring !== null}
									onClick={() => void restore(workspace.id)}
								>
									<RotateCcwIcon className={cn(restoring === workspace.id && "animate-spin")} />
								</SidebarMenuAction>
							</Hint>
						</SidebarMenuSubItem>
					))}
				</SidebarMenuSub>
			) : null}
		</SidebarMenuSubItem>
	);
};
