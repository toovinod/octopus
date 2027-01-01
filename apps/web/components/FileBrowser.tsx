"use client";

import {
	ChevronLeftIcon,
	FileIcon,
	FolderIcon,
	RefreshCwIcon,
	Copy,
	Search,
	ChevronRight,
	FileCode2,
	FileText,
	ImageIcon,
	ChevronDown,
	ChevronUp,
} from "lucide-react";
import type { FileContent, FileEntry } from "@repo/contracts/WorkspaceFile";
import { useDaemonValue } from "../lib/useDaemonValue.ts";
import { errorMessage, callDaemon } from "../lib/daemonRuntime.ts";
import type { Workspace } from "@repo/contracts/Workspace";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button } from "@repo/ui/components/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast, takeFileRequest, useAppState } from "../lib/store.ts";
import { Hint } from "./Hint.tsx";

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

// Folder by folder, the way git sees the workspace: ignored files are left out.
export const FileBrowser = ({ workspace }: { readonly workspace: Workspace }) => {
	const [query, setQuery] = useState("");
	const [folder, setFolder] = useState("");
	const [file, setFile] = useState<string | null>(null);
	const request = useAppState((current) => current.fileRequest);
	useEffect(() => {
		if (request === null || request.workspaceId !== workspace.id) return;
		setQuery("");
		setFolder(parentOf(request.path));
		setFile(request.path);
		takeFileRequest();
	}, [request, workspace.id]);
	if (file !== null) {
		return <FileViewer key={file} workspace={workspace} path={file} onBack={() => setFile(null)} />;
	}
	return (
		<div className="flex h-full min-h-0 flex-col">
			<label className="mx-3 my-2 flex shrink-0 items-center gap-2 rounded-lg border bg-muted/40 px-2 focus-within:ring-1 focus-within:ring-ring">
				<Search size={14} className="text-muted-foreground" />
				<input
					aria-label="Find workspace file"
					type="search"
					placeholder="Find a file…"
					className="min-w-0 flex-1 py-2 text-xs outline-none"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Escape") setQuery("");
						if (query.trim() && !e.nativeEvent.isComposing && (e.key === "ArrowDown" || e.key === "Enter")) {
							const first = e.currentTarget.closest("label")?.nextElementSibling?.querySelector("button");
							if (first instanceof HTMLButtonElement) {
								e.preventDefault();
								if (e.key === "Enter") first.click();
								else first.focus();
							}
						}
					}}
				/>
			</label>
			{query.trim() ? (
				<FileMatches
					query={query.trim()}
					workspaceId={workspace.id}
					open={(path) => {
						setFolder(parentOf(path));
						setFile(path);
					}}
				/>
			) : (
				<FolderList
					key={folder}
					workspace={workspace}
					folder={folder}
					onOpen={(entry) => (entry.kind === "directory" ? setFolder(entry.path) : setFile(entry.path))}
					navigate={setFolder}
				/>
			)}
		</div>
	);
};

const FolderList = ({
	workspace,
	folder,
	onOpen,
	navigate,
}: {
	readonly workspace: Workspace;
	readonly folder: string;
	readonly onOpen: (entry: FileEntry) => void;
	readonly navigate: (path: string) => void;
}) => {
	const { loaded: entries, reload } = useDaemonValue(
		() => callDaemon((daemon) => daemon.listDirectory({ workspaceId: workspace.id, path: folder })),
		`${workspace.id}:${folder}`,
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2 text-xs">
				{folder === "" ? null : (
					<Button variant="ghost" size="icon-xs" onClick={() => navigate(parentOf(folder))} aria-label="Up one folder">
						<ChevronLeftIcon />
					</Button>
				)}
				<nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center gap-1 overflow-auto">
					<button
						type="button"
						onClick={() => navigate("")}
						className="shrink-0 hover:underline"
						title={workspace.name}
					>
						Root
					</button>
					{folder !== "" &&
						folder.split("/").map((part, index, parts) => {
							const path = parts.slice(0, index + 1).join("/");
							return (
								<button
									key={path}
									type="button"
									onClick={() => navigate(path)}
									className="flex shrink-0 items-center gap-1 hover:underline"
								>
									<ChevronRight size={12} />
									{part}
								</button>
							);
						})}
				</nav>
				<Hint label="Reload the folder">
					<Button variant="ghost" size="icon-xs" aria-label="Reload the folder" onClick={reload}>
						<RefreshCwIcon />
					</Button>
				</Hint>
			</div>
			{entries.state === "loading" ? (
				<p role="status" className="p-3 text-xs">
					Reading folder…
				</p>
			) : entries.state === "failed" ? (
				<p className="p-3 text-xs text-destructive">{entries.message}</p>
			) : entries.value.length === 0 ? (
				<p className="p-3 text-xs text-muted-foreground">This folder is empty.</p>
			) : (
				<EntryRows entries={entries.value} onOpen={onOpen} />
			)}
		</div>
	);
};

const ENTRY_HEIGHT = 28;

// Virtualized, since a folder like node_modules can hold thousands of entries.
const EntryRows = ({
	entries,
	onOpen,
}: {
	readonly entries: ReadonlyArray<FileEntry>;
	readonly onOpen: (entry: FileEntry) => void;
}) => {
	const scrollRef = useRef<HTMLDivElement>(null);
	const virtualizer = useVirtualizer({
		count: entries.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => ENTRY_HEIGHT,
		getItemKey: (index) => entries[index]?.path ?? index,
		overscan: 20,
	});
	return (
		<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-1">
			<div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
				{virtualizer.getVirtualItems().map((row) => {
					const entry = entries[row.index];
					return entry === undefined ? null : (
						<button
							key={row.key}
							type="button"
							onClick={() => onOpen(entry)}
							className="absolute inset-x-0 flex h-7 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
							style={{ transform: `translateY(${row.start}px)` }}
						>
							{entry.kind === "directory" ? (
								<FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
							) : (
								<FileGlyph path={entry.path} />
							)}
							<span className="truncate">{entry.name}</span>
						</button>
					);
				})}
			</div>
		</div>
	);
};

const describe = (content: FileContent) => {
	switch (content.kind) {
		case "symlink":
			return `A link to ${content.target}. Octopus does not follow links.`;
		case "binary":
			return `A binary file of ${content.size} bytes.`;
		case "tooLarge":
			return `${Math.round(content.size / 1024)} KB is too large to show here. Open it in your editor.`;
		case "text":
			return null;
	}
};

const FileViewer = ({
	workspace,
	path,
	onBack,
}: {
	readonly workspace: Workspace;
	readonly path: string;
	readonly onBack: () => void;
}) => {
	const { loaded: content, reload } = useDaemonValue(
		() => callDaemon((daemon) => daemon.readFile({ workspaceId: workspace.id, path })),
		`${workspace.id}:${path}`,
	);
	return (
		<div className="flex h-full flex-col">
			<div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2 text-xs">
				<Button variant="ghost" size="icon-xs" onClick={onBack} aria-label="Back to the folder">
					<ChevronLeftIcon />
				</Button>
				<span title={path} className="min-w-0 flex-1 truncate font-mono">
					{path}
				</span>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Copy relative path"
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(path);
							toast("Path copied", "info");
						} catch {
							toast("Could not copy the path.");
						}
					}}
				>
					<Copy />
				</Button>
				<Button variant="ghost" size="icon-xs" aria-label="Reload file" onClick={reload}>
					<RefreshCwIcon />
				</Button>
			</div>
			{content.state === "loading" ? (
				<p className="p-3 text-xs" role="status">
					Reading file…
				</p>
			) : content.state === "failed" ? (
				<p className="p-3 text-xs text-destructive">{content.message}</p>
			) : content.value.kind === "text" ? (
				<TextLines text={content.value.text} />
			) : (
				<p className="p-3 text-xs text-muted-foreground">{describe(content.value)}</p>
			)}
		</div>
	);
};

const TextLines = ({ text }: { readonly text: string }) => {
	const [find, setFind] = useState("");
	const [cursor, setCursor] = useState(0);
	const lines = useMemo(() => text.split("\n"), [text]);
	const scrollRef = useRef<HTMLDivElement>(null);
	const virtualizer = useVirtualizer({
		count: lines.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => 18,
		overscan: 30,
	});
	const matches = useMemo(() => {
		if (!find) return [];
		const needle = find.toLowerCase();
		return lines.flatMap((line, index) => (line.toLowerCase().includes(needle) ? [index] : []));
	}, [lines, find]);
	const current = matches.length ? cursor % matches.length : 0;
	const hit = matches[current];
	useEffect(() => {
		if (hit !== undefined) virtualizer.scrollToIndex(hit, { align: "center" });
	}, [hit, virtualizer]);
	const step = (delta: number) => {
		if (matches.length) setCursor((current + delta + matches.length) % matches.length);
	};
	return (
		<>
			<div className="flex items-center gap-1 border-b px-3 py-1 text-xs">
				<Search size={14} />
				<input
					type="search"
					aria-label="Find in file"
					placeholder="Find in file"
					className="min-w-0 flex-1 px-1 py-1"
					value={find}
					onChange={(e) => {
						setFind(e.target.value);
						setCursor(0);
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing) step(e.shiftKey ? -1 : 1);
					}}
				/>
				<span className="text-muted-foreground">
					{find ? `${matches.length ? current + 1 : 0} / ${matches.length}` : `${lines.length} lines`}
				</span>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Previous matching line"
					disabled={!matches.length}
					onClick={() => step(-1)}
				>
					<ChevronUp />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Next matching line"
					disabled={!matches.length}
					onClick={() => step(1)}
				>
					<ChevronDown />
				</Button>
			</div>

			<div ref={scrollRef} className="min-h-0 flex-1 overflow-auto font-mono text-xs">
				<div className="relative min-w-full" style={{ height: virtualizer.getTotalSize() }}>
					{virtualizer.getVirtualItems().map((row) => (
						<div
							key={row.key}
							data-index={row.index}
							ref={virtualizer.measureElement}
							className={hit === row.index ? "absolute inset-x-0 flex bg-primary/20" : "absolute inset-x-0 flex"}
							style={{ transform: `translateY(${row.start}px)` }}
						>
							<span className="w-12 shrink-0 pr-3 text-right text-muted-foreground/60 select-none">
								{row.index + 1}
							</span>
							<span className="min-w-0 flex-1 pr-3 break-all whitespace-pre-wrap">{lines[row.index]}</span>
						</div>
					))}
				</div>
			</div>
		</>
	);
};

function FileGlyph({ path }: { path: string }) {
	const Icon = /\.(tsx?|jsx?|rs|py|go|css|html|json|swift)$/i.test(path)
		? FileCode2
		: /\.(png|jpe?g|gif|svg|webp)$/i.test(path)
			? ImageIcon
			: /\.(md|txt|mdx)$/i.test(path)
				? FileText
				: FileIcon;
	return <Icon className="size-3.5 shrink-0 text-primary/80" />;
}

function FileMatches({
	workspaceId,
	query,
	open,
}: {
	workspaceId: string;
	query: string;
	open: (path: string) => void;
}) {
	const [result, setResult] = useState<{
		query: string;
		paths: readonly string[];
		truncated?: boolean;
		error?: string;
	} | null>(null);
	useEffect(() => {
		let live = true;
		const timer = setTimeout(
			() =>
				void Promise.all([
					callDaemon((d) => d.searchFiles({ workspaceId, query })),
					callDaemon((d) => d.getFileIndexStatus({ workspaceId })),
				]).then(
					([paths, { truncated }]) => {
						if (live) setResult({ query, paths, truncated });
					},
					(error) => {
						if (live) setResult({ query, paths: [], error: errorMessage(error) });
					},
				),
			120,
		);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [query, workspaceId]);
	if (!result || result.query !== query)
		return (
			<p className="p-3 text-xs" role="status">
				Finding files…
			</p>
		);
	const cut = result.truncated && (
		<p className="p-3 text-xs text-muted-foreground">Searching the first 20,000 files.</p>
	);
	if (!result.paths.length)
		return (
			<div>
				<p className="p-3 text-xs" role="status">
					{result.error ?? "No matching files."}
				</p>
				{cut}
			</div>
		);
	return (
		<div className="min-h-0 flex-1 overflow-auto px-2">
			{result.paths.map((path) => (
				<button
					type="button"
					key={path}
					title={path}
					className="flex w-full items-center gap-2 rounded-lg p-2 text-left text-xs hover:bg-muted focus:bg-accent"
					onClick={() => open(path)}
					onKeyDown={(e) => {
						if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
						e.preventDefault();
						const next =
							e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
						if (next instanceof HTMLButtonElement) next.focus();
						else if (e.key === "ArrowUp")
							e.currentTarget.parentElement?.previousElementSibling?.querySelector("input")?.focus();
					}}
				>
					<FileGlyph path={path} />
					<span className="min-w-0">
						<span className="block truncate">{path.split("/").at(-1)}</span>
						<span className="block truncate text-muted-foreground">{parentOf(path) || "Root"}</span>
					</span>
				</button>
			))}
			{cut}
		</div>
	);
}
