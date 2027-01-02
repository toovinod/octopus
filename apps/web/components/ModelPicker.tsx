"use client";
import { callDaemon } from "../lib/daemonRuntime.ts";
import type { RegistryView } from "@repo/contracts/ProviderRegistry";
import { timeFrame } from "../lib/responsiveness.ts";

import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from "@repo/ui/components/dialog";
import type { AgentInfo, AgentSession, AgentKind } from "@repo/contracts/AgentSession";
import { getState, updateSessionSettings, updateSettings, useAppState } from "../lib/store.ts";
import { modelCatalog, modelKey } from "../lib/modelCatalog.ts";
import { Button } from "@repo/ui/components/button";
import { useState, useRef, useEffect } from "react";

const effortLabel = (level: string | null) => (level === "xhigh" ? "Extra high" : level);

export function ModelPicker({ session, agent }: { session: AgentSession; agent: AgentInfo | undefined }) {
	const [open, setOpen] = useState(false);
	const current = agent?.models.find((row) => row.id === session.model);
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) timeFrame("Model picker");
				setOpen(next);
			}}
		>
			<DialogTrigger asChild>
				<Button
					variant="ghost"
					size="xs"
					className="max-w-[55%] gap-1.5"
					aria-label={`Choose model, ${session.agent} ${current?.label ?? session.model}`}
				>
					<svg
						width="16"
						height="16"
						viewBox="0 0 20 20"
						aria-hidden="true"
						stroke="currentColor"
						fill="none"
						strokeWidth="1.5"
						strokeLinejoin="round"
						className="text-primary"
					>
						<path d="m10 2 7 4-7 4-7-4zM3 10l7 4 7-4M3 14l7 4 7-4" />
					</svg>
					<span className="truncate">{current?.label ?? session.model}</span>
					{current?.efforts.length ? (
						<span className="capitalize text-muted-foreground">
							{effortLabel(session.effort ?? current.defaultEffort)}
						</span>
					) : null}
					<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
						<path d="m3 5 3 3 3-3" stroke="currentColor" strokeWidth="1.5" fill="none" />
					</svg>
				</Button>
			</DialogTrigger>
			{open && <Catalog key={session.id} session={session} close={() => setOpen(false)} />}
		</Dialog>
	);
}

function Catalog({ session, close }: { session: AgentSession; close: () => void }) {
	const projectId = useAppState((s) => s.workspaces[session.workspaceId]?.projectId);
	const [inventory, setInventory] = useState<{ registry: RegistryView; agents: readonly AgentInfo[] } | null>(null);
	const [account, setAccount] = useState(session.providerInstanceId ?? `${session.agent}:${session.authMode}`);
	const [error, setError] = useState(false);
	useEffect(() => {
		let current = true;
		if (projectId)
			void callDaemon((d) => d.providerCapabilities({ version: 2, projectId })).then(
				(result) => {
					if (current) setInventory(result);
				},
				() => {
					if (current) setError(true);
				},
			);
		return () => {
			current = false;
		};
	}, [projectId]);
	const instance = (a: AgentInfo) => a.providerInstanceId ?? `${a.kind}:${a.authMode}`;
	const options = inventory?.agents ?? [];
	const allowed = (a: AgentInfo) =>
		inventory?.registry.instances.some((p) => p.id === instance(a) && p.enabled) && a.availability.status === "ready";
	const agents = options.filter((a) => instance(a) === account && allowed(a));
	const { favoriteModels, recentModels } = useAppState((s) => s.settings);
	const [scope, setScope] = useState<"all" | "favorites" | AgentKind>("all");
	const [query, setQuery] = useState("");
	const [picked, pick] = useState(modelKey(session.agent, session.model));
	const [efforts, setEfforts] = useState<Record<string, string>>({});
	const [saving, setSaving] = useState(false);
	const list = useRef<HTMLDivElement>(null);
	const rows = modelCatalog(agents, scope, query, favoriteModels, recentModels);
	const selected = rows.find((row) => row.key === picked) ?? rows[0];
	const switching = selected && (selected.agent.kind !== session.agent || account !== session.providerInstanceId);
	const busy = switching && (session.status === "running" || session.status === "awaitingApproval");
	const effort = selected
		? (efforts[selected.key] ??
			(selected.agent.kind === session.agent && selected.model.id === session.model ? session.effort : null) ??
			selected.model.defaultEffort)
		: null;
	const apply = async () => {
		if (!selected || busy || saving || selected.agent.availability.status !== "ready") return;
		setSaving(true);
		try {
			const ok = await updateSessionSettings(session.id, {
				providerInstanceId: account,
				agent: selected.agent.kind,
				model: selected.model.id,
				effort,
			});
			if (!ok) return;
			updateSettings({
				lastAgent: selected.agent.kind,
				lastModel: selected.model.id,
				recentModels: [selected.key, ...getState().settings.recentModels.filter((key) => key !== selected.key)].slice(
					0,
					12,
				),
			});
			close();
		} finally {
			setSaving(false);
		}
	};
	return (
		<DialogContent className="gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[39rem]">
			<DialogTitle className="sr-only">Choose a model</DialogTitle>
			<DialogDescription className="sr-only">
				Search models and select reasoning effort. Changing providers keeps this thread.
			</DialogDescription>
			<select
				aria-label="Provider account"
				className="ml-4 mr-12 mt-3 min-w-0 rounded-sm border bg-background px-2 py-1 text-sm"
				value={account}
				onChange={(e) => {
					setAccount(e.target.value);
					setScope("all");
					pick("");
					setEfforts({});
				}}
			>
				{!inventory && <option>{error ? "Could not load accounts" : "Checking accounts…"}</option>}
				{options.map((a) => (
					<option key={instance(a)} value={instance(a)} disabled={!allowed(a)}>
						{a.providerInstanceId ? `${a.kind} · ` : ""}
						{inventory?.registry.instances.find((p) => p.id === instance(a))?.displayName}
						{!allowed(a) ? " · unavailable" : ""}
					</option>
				))}
			</select>
			<input
				type="search"
				aria-label="Search models"
				placeholder="Search providers and models…"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				className="h-14 w-full border-b bg-transparent px-5 pr-12 text-sm outline-none"
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) {
						event.preventDefault();
						void apply();
					}
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						const index = rows.findIndex((row) => row.key === selected?.key);
						const next = (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
						const item = rows[next];
						if (item) {
							pick(item.key);
							list.current?.children.item(next)?.scrollIntoView({ block: "nearest" });
						}
					}
				}}
			/>
			<div className="grid grid-cols-[8.5rem_minmax(0,1fr)]">
				<div className="flex flex-col gap-1 border-r bg-sidebar p-2">
					{(["all", "favorites", ...agents.map((a) => a.kind)] as const).map((kind) => (
						<button
							type="button"
							key={kind}
							aria-pressed={scope === kind}
							className="rounded-lg px-3 py-2 text-left text-sm capitalize text-muted-foreground hover:bg-muted aria-pressed:bg-accent aria-pressed:text-foreground"
							onClick={() => {
								setScope(kind);
								setQuery("");
							}}
						>
							{kind === "all" ? "All models" : kind}
						</button>
					))}
				</div>
				<div ref={list} className="h-[min(36vh,20rem)] space-y-1 overflow-y-auto p-2">
					{rows.map((row) => (
						<div
							key={row.key}
							className={`flex items-center rounded-lg ${row.key === selected?.key ? "bg-accent" : "hover:bg-muted"}`}
						>
							<button
								type="button"
								className="min-w-0 flex-1 rounded-lg p-2.5 text-left"
								aria-pressed={row.key === selected?.key}
								onClick={() => pick(row.key)}
							>
								<span className="block truncate text-sm font-medium">{row.model.label}</span>
								<span className="block truncate text-xs text-muted-foreground capitalize">
									{row.agent.kind}
									{row.agent.availability.status !== "ready" ? " · Unavailable" : row.position >= 0 ? " · Recent" : ""}
									{row.model.contextWindow ? ` · ${Math.round(row.model.contextWindow / 1000)}k context` : ""}
								</span>
							</button>
							<button
								type="button"
								aria-label={`Favorite ${row.model.label}`}
								aria-pressed={row.favorite}
								className="mr-2 rounded-md p-2 text-muted-foreground hover:text-foreground aria-pressed:text-primary"
								onClick={() =>
									updateSettings({
										favoriteModels: row.favorite
											? favoriteModels.filter((key) => key !== row.key)
											: [...favoriteModels, row.key],
									})
								}
							>
								<svg
									width="16"
									height="16"
									viewBox="0 0 20 20"
									aria-hidden="true"
									stroke="currentColor"
									strokeWidth="1.4"
									strokeLinejoin="round"
									fill={row.favorite ? "currentColor" : "none"}
								>
									<path d="m10 2 2.4 5.1 5.6.8-4 4 .9 5.6-4.9-2.7-5 2.7 1-5.6-4-4 5.6-.8Z" />
								</svg>
							</button>
						</div>
					))}
					{!rows.length && (
						<p className="p-5 text-sm text-muted-foreground">
							{scope === "favorites" && !query
								? "Star a model to pin it here."
								: "No models found. Check your search or provider settings."}
						</p>
					)}
				</div>
			</div>
			{selected && (
				<div className="space-y-3 border-t p-4">
					{selected.model.description && (
						<p className="line-clamp-2 text-xs text-muted-foreground">{selected.model.description}</p>
					)}
					{selected.model.efforts.length > 0 && (
						<div className="flex flex-wrap items-center gap-1 text-xs">
							<span className="mr-2 text-muted-foreground">Reasoning</span>
							{selected.model.efforts.map((level) => (
								<button
									key={effortLabel(level)}
									type="button"
									aria-pressed={level === effort}
									onClick={() => setEfforts({ ...efforts, [selected.key]: level })}
									className="rounded-md px-2 py-1 capitalize hover:bg-muted aria-pressed:bg-accent aria-pressed:text-primary"
								>
									{effortLabel(level)}
								</button>
							))}
						</div>
					)}
					<div className="flex items-center justify-between gap-3">
						<p className="text-xs text-muted-foreground">
							{selected.agent.availability.status !== "ready"
								? "Connect this provider in Settings."
								: switching
									? busy
										? "Finish or stop this turn first."
										: `Recent messages go to ${selected.agent.kind} on your next turn (${selected.agent.authMode === "apiKey" ? "API key" : selected.agent.availability.payPerUse ? "pay per use" : "subscription"}).`
									: "Applies to the next turn."}
						</p>
						<Button
							disabled={saving || busy || selected.agent.availability.status !== "ready"}
							size="sm"
							onClick={() => void apply()}
						>
							{saving ? "Saving…" : switching ? "Switch provider" : "Use model"}
						</Button>
					</div>
				</div>
			)}
		</DialogContent>
	);
}
