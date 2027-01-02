"use client";

import { callDaemon } from "../lib/daemonRuntime.ts";
import type { CliStatus } from "@repo/contracts/ProviderRegistry";
import type { ChangeProvider, RegistryView } from "@repo/contracts/ProviderRegistry";
import { providers } from "../lib/providers.ts";
import {
	openDialog,
	refreshAgents,
	removeAgentApiKey,
	setAgentApiKey,
	setAgentAuthMode,
	signOutAgent,
	startAgentLogin,
	submitAgentLoginCode,
	toast,
	updateSettings,
	useAppState,
} from "../lib/store.ts";
import type { AgentAvailability, AgentInfo, AgentLoginMethod } from "@repo/contracts/AgentSession";
import { Tabs, TabsList, TabsTrigger } from "@repo/ui/components/tabs";
import type { Settings } from "../lib/settings.ts";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@repo/ui/components/dropdown-menu";
import { isMac } from "../lib/shortcutKey.ts";
import { isDesktop, openExternal, openLogsFolder, playChime } from "../lib/desktop.ts";
import { Switch } from "@repo/ui/components/switch";
import { Button } from "@repo/ui/components/button";
import { Input } from "@repo/ui/components/input";
import { Label } from "@repo/ui/components/label";
import { useDaemonValue } from "../lib/useDaemonValue.ts";
import { PalettePicker } from "./PalettePicker.tsx";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { cn } from "@repo/ui/lib/utils";

import { Responsiveness } from "./Responsiveness.tsx";
import { Activity, ChevronDownIcon, Shield } from "lucide-react";
import { Updates } from "./Updates.tsx";
import { Download, Bell, MessagesSquare, Palette, PanelsTopLeft, Search, TerminalSquare, Workflow } from "lucide-react";

const sections = [
	["accounts", "Providers", Workflow, "accounts claude codex subscription sign in login api key"],
	["appearance", "Appearance", Palette, "theme dark light palette colors text size font"],
	[
		"chat",
		"Chat",
		MessagesSquare,
		"composer send shortcut enter spelling keyboard reasoning thinking summary lead subagent usage limit reset continue",
	],
	["notifications", "Notifications", Bell, "alerts desktop sound chime"],
	["diff", "Changes", PanelsTopLeft, "git diff split unified files"],
	["terminal", "Terminal", TerminalSquare, "shell font size cursor blink"],
	["performance", "Performance", Activity, "latency metrics diagnostics timings speed startup login shell environment"],
	["privacy", "Privacy", Shield, "logs diagnostics trace"],
	["updates", "Updates", Download, "about version install release maintenance"],
] as const;
type Section = (typeof sections)[number][0];

export const SettingsDialog = () => {
	const dialog = useAppState((s) => s.dialog);
	return (
		<Dialog open={dialog?.kind === "settings"} onOpenChange={(next) => !next && openDialog(null)}>
			{dialog?.kind === "settings" && <Preferences tab={dialog.tab} />}
		</Dialog>
	);
};

function Preferences({ tab }: { tab: Section }) {
	const [query, setQuery] = useState("");
	const matches = sections.filter(([, label, , keywords]) =>
		query
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.every((word) => `${label} ${keywords}`.toLowerCase().includes(word)),
	);
	const section = matches.find(([id]) => id === tab) ?? matches[0];
	return (
		<DialogContent className="flex h-[min(42rem,90vh)] gap-0 overflow-hidden p-0 sm:max-w-4xl">
			<aside className="flex w-[28%] max-w-56 shrink-0 flex-col gap-4 border-r bg-muted/35 p-3">
				<DialogTitle className="px-2 pt-2 text-base">Settings</DialogTitle>
				<DialogDescription className="sr-only">
					Search preferences and manage providers for this device.
				</DialogDescription>
				<div className="relative">
					<Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
					<Input
						type="search"
						aria-label="Search settings"
						placeholder="Search settings"
						className="pl-8"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<nav aria-label="Settings categories" className="flex flex-col gap-1 overflow-y-auto">
					{matches.map(([id, label, Icon]) => (
						<button
							type="button"
							key={id}
							aria-current={section?.[0] === id ? "page" : undefined}
							onClick={() => openDialog({ kind: "settings", tab: id })}
							className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-muted aria-[current=page]:bg-accent aria-[current=page]:text-foreground"
						>
							<Icon className="size-4" strokeWidth={1.6} />
							{label}
						</button>
					))}
				</nav>
			</aside>
			{section ? (
				<div key={section[0]} className="min-w-0 flex-1 overflow-y-auto px-8 py-6">
					<h2 className="mb-6 font-semibold">{section[1]}</h2>
					{section[0] === "accounts" ? (
						<Accounts />
					) : section[0] === "appearance" ? (
						<Appearance />
					) : section[0] === "notifications" ? (
						<Notifications />
					) : section[0] === "performance" ? (
						<Responsiveness />
					) : section[0] === "privacy" ? (
						<Privacy />
					) : section[0] === "updates" ? (
						<Updates />
					) : (
						<Options tab={section[0]} />
					)}
				</div>
			) : (
				<div role="status" className="m-auto text-center text-sm">
					No matching settings
					<Button variant="link" onClick={() => setQuery("")}>
						Clear search
					</Button>
				</div>
			)}
		</DialogContent>
	);
}

function Privacy() {
	const [opening, setOpening] = useState(false);
	async function showFolder() {
		setOpening(true);
		try {
			await openLogsFolder();
		} catch {
			toast("Could not open the logs folder. Check that it exists and you have permission to open it.");
		} finally {
			setOpening(false);
		}
	}
	return (
		<div className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl border p-4">
			<div className="min-w-0 flex-1 basis-72">
				<h3 className="text-sm font-medium">Logs on this computer</h3>
				<p className="mt-0.5 text-xs text-muted-foreground">
					Never include prompts, replies, file contents or keys. Never sent by themselves.
				</p>
			</div>
			{isDesktop() && (
				<Button variant="outline" size="sm" disabled={opening} onClick={showFolder}>
					{isMac() ? "Show in Finder" : "Show folder"}
				</Button>
			)}
		</div>
	);
}

function Options({ tab }: { tab: "chat" | "terminal" | "diff" }) {
	const s = useAppState((state) => state.settings);
	return (
		<div className="flex flex-col gap-5 rounded-xl border p-5">
			{tab === "chat" ? (
				<>
					<Choice<Settings["followUpBehavior"]>
						label="Follow-up behavior"
						value={s.followUpBehavior}
						options={[
							["queue", "Queue"],
							["steer", "Steer"],
						]}
						onChange={(followUpBehavior) => updateSettings({ followUpBehavior })}
					/>
					<p className="text-xs text-muted-foreground">
						{s.sendShortcut === "enter" ? "⌘ / Ctrl + Enter" : "⌘ / Ctrl + Alt + Enter"} sends the other way while
						working.
					</p>
					<Choice<Settings["sendShortcut"]>
						label="Send message"
						value={s.sendShortcut}
						options={[
							["enter", "Enter"],
							["modified", "⌘ / Ctrl + Enter"],
						]}
						onChange={(sendShortcut) => updateSettings({ sendShortcut })}
					/>
					<p className="text-xs text-muted-foreground">Shift + Enter always inserts a new line.</p>
					<Label className="flex justify-between">
						Check spelling in drafts
						<Switch checked={s.spellCheck} onCheckedChange={(spellCheck) => updateSettings({ spellCheck })} />
					</Label>
					{(["leadReasoning", "subagentReasoning"] as const).map((key) => (
						<Choice<Settings[typeof key]>
							key={key}
							label={key === "leadReasoning" ? "Chat and lead reasoning" : "Subagent reasoning"}
							value={s[key]}
							options={[
								["hidden", "Hidden"],
								["collapsed", "Collapsed"],
								["expanded", "Expanded"],
							]}
							onChange={(value) => updateSettings({ [key]: value })}
						/>
					))}
					<p className="text-xs text-muted-foreground">Applies to summaries shared by the provider when available.</p>
					<ContinueAfterLimits />
				</>
			) : tab === "terminal" ? (
				<>
					<Choice<Settings["terminalSize"]>
						label="Text size"
						value={s.terminalSize}
						options={[
							["12", "12 px"],
							["14", "14 px"],
							["16", "16 px"],
						]}
						onChange={(terminalSize) => updateSettings({ terminalSize })}
					/>
					<Label className="flex justify-between">
						Blink cursor
						<Switch checked={s.cursorBlink} onCheckedChange={(cursorBlink) => updateSettings({ cursorBlink })} />
					</Label>
				</>
			) : (
				<Choice<Settings["diffMode"]>
					label="Diff layout"
					value={s.diffMode}
					options={[
						["unified", "Unified"],
						["split", "Side by side"],
					]}
					onChange={(diffMode) => updateSettings({ diffMode })}
				/>
			)}
		</div>
	);
}

// The daemon keeps this one, since it continues chats while no window is open.
function ContinueAfterLimits() {
	const { loaded, reload, replace } = useDaemonValue(
		() => callDaemon((daemon) => daemon.getContinueAfterLimits()),
		"continueAfterLimits",
	);
	const [saving, setSaving] = useState<boolean | null>(null);
	const [failed, setFailed] = useState(false);
	const save = async (enabled: boolean) => {
		if (saving !== null) return;
		setSaving(enabled);
		setFailed(false);
		try {
			await callDaemon((daemon) => daemon.setContinueAfterLimits({ enabled }));
			replace(enabled);
		} catch {
			setFailed(true);
		} finally {
			setSaving(null);
		}
	};
	return (
		<div className="flex items-center justify-between gap-4">
			<div className="flex min-w-0 flex-col gap-1">
				<Label htmlFor="continue-after-limits">Continue after usage limits</Label>
				<p id="continue-after-limits-about" className="text-xs text-muted-foreground">
					When a limit resets, paused tasks and chats carry on by themselves.
				</p>
				{failed && (
					<p role="alert" className="text-xs">
						Could not save.
					</p>
				)}
				{loaded.state === "failed" && (
					<p role="alert" className="flex items-center gap-2 text-xs">
						Could not load this setting.
						<Button variant="ghost" size="xs" onClick={reload}>
							Retry
						</Button>
					</p>
				)}
			</div>
			<Switch
				id="continue-after-limits"
				aria-describedby="continue-after-limits-about"
				checked={saving ?? (loaded.state === "ready" && loaded.value)}
				disabled={loaded.state !== "ready"}
				onCheckedChange={(enabled) => void save(enabled)}
			/>
		</div>
	);
}

const Accounts = () => {
	const projects = useAppState((current) => current.projects);
	const [scope, setScope] = useState("");
	const [reload, setReload] = useState(0);
	const projectId = projects[scope]?.id ?? null;
	return (
		<div className="flex flex-col gap-3">
			<label className="flex items-center justify-between gap-2 text-sm">
				Scope
				<select
					className="max-w-64 truncate rounded-sm border bg-background px-2 py-1"
					value={projectId ?? ""}
					onChange={(e) => setScope(e.target.value)}
				>
					<option value="">This machine</option>
					{Object.values(projects).map((p) => (
						<option key={p.id} value={p.id}>
							{p.name}
						</option>
					))}
				</select>
			</label>
			<ProviderRows
				key={JSON.stringify([projectId, reload])}
				projectId={projectId}
				retry={() => {
					setReload((n) => n + 1);
					void refreshAgents();
				}}
			/>
		</div>
	);
};

function ProviderRows({ projectId, retry }: { projectId: string | null; retry: () => void }) {
	const refreshed = useAppState((current) => current.agents);
	const [agents, setAgents] = useState<readonly AgentInfo[]>([]);
	const [selected, select] = useState<Record<string, string>>({});
	const [adding, setAdding] = useState(false);
	const [kind, setKind] = useState<AgentInfo["kind"]>("codex");
	const [name, setName] = useState("");
	const [refresh, reload] = useState(0);
	const [view, setView] = useState<RegistryView | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [failed, setFailed] = useState<string | null>(null);

	useEffect(() => {
		let current = true;
		if (!refreshed.length && refresh === 0) return;
		void callDaemon((d) => d.providerCapabilities({ version: 2, projectId })).then(
			(result) => {
				if (current) {
					setView(result.registry);
					setAgents(result.agents);
					setFailed(null);
				}
			},
			() => {
				if (current) setFailed("load");
			},
		);
		return () => {
			current = false;
		};
	}, [projectId, refreshed, refresh]);
	const save = async (instanceId: string, change: ChangeProvider["change"]) => {
		if (!view || busy) return;
		setBusy(instanceId);
		setFailed(null);
		try {
			setView(
				await callDaemon((d) =>
					d.changeProvider({ version: 2, projectId, expectedRevision: view.revision, instanceId, change }),
				),
			);
		} catch {
			setFailed(instanceId);
		} finally {
			setBusy(null);
		}
	};
	if (!view || !agents.length)
		return (
			<div className="flex items-center gap-2 text-xs text-muted-foreground">
				{failed ? "Could not load providers." : "Checking your agents."}
				<Button variant="secondary" size="sm" onClick={retry}>
					Retry
				</Button>
			</div>
		);
	return (
		<>
			{projectId === null &&
				(adding ? (
					<form
						className="flex flex-wrap items-center gap-2 text-sm"
						onSubmit={async (event) => {
							event.preventDefault();
							if (!name.trim() || busy) return;
							setBusy("add");
							try {
								const next = await callDaemon((d) =>
									d.addProviderProfile({ agent: kind, displayName: name.trim(), expectedRevision: view.revision }),
								);
								const added = next.instances.at(-1);
								if (added) select((current) => ({ ...current, [kind]: added.id }));
								setName("");
								setAdding(false);
								reload((n) => n + 1);
							} catch {
								toast("Could not create profile. Refresh and use a unique name.");
							} finally {
								setBusy(null);
							}
						}}
					>
						<select
							aria-label="Provider"
							className="rounded-sm border bg-background p-1"
							value={kind}
							onChange={(e) => setKind(e.target.value === "claude" ? "claude" : "codex")}
						>
							<option value="codex">Codex</option>
							<option value="claude">Claude</option>
						</select>
						<input
							aria-label="Account name"
							className="min-w-0 flex-1 rounded-sm border px-2 py-1"
							placeholder="Work"
							maxLength={64}
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
						<Button type="submit" size="sm" disabled={!name.trim() || !!busy}>
							Create profile
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => setAdding(false)}>
							Cancel
						</Button>
					</form>
				) : (
					<Button className="self-end rounded-sm" size="sm" variant="secondary" onClick={() => setAdding(true)}>
						+ Add account
					</Button>
				))}
			{failed === "load" && <span role="alert">Could not refresh provider status.</span>}
			{agents
				.filter((a) => !a.providerInstanceId)
				.map((base) => {
					const choices = agents.filter((a) => a.kind === base.kind);
					const agent = choices.find((a) => a.providerInstanceId === selected[base.kind]) ?? base;
					const profile = view.instances.find(
						(p) => p.id === (agent.providerInstanceId ?? `${agent.kind}:${agent.authMode}`),
					);
					if (!profile) return null;
					const disabled = busy !== null || profile.blocked === "administrator";
					const controls = (
						<div key={profile.id} className="ml-auto flex flex-wrap items-center justify-end gap-2 text-xs">
							{choices.length > 1 && (
								<select
									aria-label={providers[base.kind].name + " account"}
									className="max-w-40 truncate rounded-sm border bg-background p-1"
									value={agent.providerInstanceId ?? ""}
									onChange={(e) => select({ ...selected, [base.kind]: e.target.value })}
								>
									{choices.map((a) => (
										<option key={a.providerInstanceId ?? "default"} value={a.providerInstanceId ?? ""}>
											{a.providerInstanceId
												? view.instances.find((p) => p.id === a.providerInstanceId)?.displayName
												: "Provider default"}
										</option>
									))}
								</select>
							)}
							{busy === profile.id && <span role="status">Saving…</span>}
							{failed === profile.id && (
								<span role="alert">
									Could not save.{" "}
									<Button variant="ghost" size="sm" onClick={retry}>
										Retry
									</Button>
								</span>
							)}
							{profile.blocked === "administrator" && <span>Disabled by administrator</span>}
							{projectId === null ? (
								<label htmlFor={profile.id} className="flex items-center gap-2">
									Enabled
									<Switch
										id={profile.id}
										aria-label={profile.displayName + " enabled"}
										checked={profile.globalEnabled}
										disabled={disabled}
										onCheckedChange={(on) =>
											void save(profile.id, { kind: "availability", rule: on ? "enable" : "disable" })
										}
									/>
								</label>
							) : (
								<>
									<select
										className="rounded-sm border bg-background px-2 py-1"
										value={profile.rule}
										aria-label={profile.displayName + " project access"}
										disabled={disabled}
										onChange={(event) => {
											const rule = event.target.value;
											if (rule === "inherit" || rule === "enable" || rule === "disable")
												void save(profile.id, { kind: "availability", rule });
										}}
									>
										<option value="inherit">Inherit ({profile.globalEnabled ? "on" : "off"})</option>
										<option value="enable">Enable</option>
										<option value="disable">Disable</option>
									</select>
									<label className="flex items-center gap-1">
										<input
											type="checkbox"
											aria-label={profile.displayName + " preferred"}
											checked={profile.preferred}
											disabled={disabled || !profile.enabled}
											onChange={(event) =>
												void save(profile.id, { kind: "preference", preferred: event.target.checked })
											}
										/>
										Preferred
									</label>
								</>
							)}
						</div>
					);
					return projectId === null ? (
						<div key={profile.id} className="flex flex-col gap-1">
							<AgentAccount agent={agent} controls={controls} />
							<div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
								{agent.usageWindows?.length
									? agent.usageWindows.map((win) => (
											<span key={`${win.window} ${win.model}`}>
												{win.window} · {win.usedPercent === null ? win.status : `${Math.round(win.usedPercent)}% used`}
												{win.resetsAt ? ` · resets ${new Date(win.resetsAt).toLocaleString()}` : ""}
											</span>
										))
									: "Usage unavailable"}
								<Button size="xs" variant="ghost" className="ml-auto" onClick={() => reload((n) => n + 1)}>
									Refresh
								</Button>
							</div>
						</div>
					) : (
						<section key={profile.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
							<span>{providers[agent.kind].name}</span>
							<span className="text-xs text-muted-foreground">
								{agent.authMode === "apiKey"
									? "API key"
									: agent.availability.status === "ready" && agent.availability.payPerUse
										? "Pay per use"
										: "Subscription"}
							</span>
							{controls}
						</section>
					);
				})}
		</>
	);
}

const availabilityText = (availability: AgentAvailability) => {
	switch (availability.status) {
		case "ready":
			return [
				availability.account !== null
					? `Signed in as ${availability.account}`
					: availability.payPerUse
						? "Signed in"
						: "Ready",
				availability.payPerUse ? "Console, pay per use" : undefined,
				availability.plan?.replaceAll("_", " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()),
			]
				.filter(Boolean)
				.join(" · ");
		case "needsApiKey":
			return "Needs an API key";
		case "loggedOut":
			return "Not signed in";
		case "notInstalled":
			return "Not installed on this computer";
		case "versionMismatch":
			return `Version ${availability.actual} is installed, Octopus needs ${availability.expected} or newer`;
		case "unknown":
			return availability.message;
	}
};

const claudeLoginMethods: ReadonlyArray<{ method: AgentLoginMethod; label: string; description: string }> = [
	{ method: "claudeai", label: "Claude subscription", description: "Pro, Max, Team or Enterprise plan" },
	{ method: "console", label: "Anthropic Console", description: "Pay per use" },
	{ method: "sso", label: "Single sign-on", description: "Your organization's login" },
];

const SignOut = ({ agent, onDone }: { readonly agent: AgentInfo; readonly onDone: () => void }) => {
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	// How many chats the daemon said are working on this account, once it refused to sign out for them.
	const [running, setRunning] = useState(0);
	const { name } = providers[agent.kind];
	const confirm = async () => {
		setBusy(true);
		const left = await signOutAgent(agent.kind, agent.providerInstanceId, running > 0);
		setBusy(false);
		if (left) {
			setRunning(left);
			return;
		}
		setOpen(false);
		onDone();
	};
	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				onClick={() => {
					setRunning(0);
					setOpen(true);
				}}
			>
				Sign out
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>Sign out of {name}?</DialogTitle>
						<DialogDescription>
							{running > 0 &&
								(running === 1
									? "1 chat is working and will be stopped. "
									: `${running} chats are working and will be stopped. `)}
							{!agent.providerInstanceId &&
								(agent.kind === "claude"
									? "This also signs you out of Claude Code in your terminal and removes its saved MCP logins and plugin secrets. "
									: `This also signs you out of ${name} in your terminal. `)}
							You can still read your chats, but not continue them.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="ghost" onClick={() => setOpen(false)}>
							Cancel
						</Button>
						<Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
							{running > 0 ? "Stop chats and sign out" : "Sign out"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
};

const AgentAccount = ({ agent, controls }: { readonly agent: AgentInfo; controls: ReactNode }) => {
	const [apiKey, setApiKey] = useState("");
	const [login, setLogin] = useState<string | null>(null);
	const [code, setCode] = useState("");
	const { name, account, login: flow, keyHint } = providers[agent.kind];
	const ready = agent.availability.status === "ready";
	const signIn = async (method?: AgentLoginMethod) => {
		const started = await startAgentLogin(agent.kind, agent.providerInstanceId, method);
		if (started === null) return;
		setLogin(started.authUrl);
		// claude opens the browser itself. Codex leaves it to us.
		if (flow === "external") {
			openExternal(started.authUrl).catch(() => toast("Could not open the sign-in page. Open the link below instead."));
		}
	};
	const closeLogin = useCallback(() => {
		setLogin(null);
		setCode("");
	}, []);
	const endedLogins = useAppState((current) => current.endedLogins[agent.kind]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a sign-in that ended makes its link and code useless.
	useEffect(closeLogin, [endedLogins]);
	const signInLabel = ready ? "Switch account" : `Sign in with ${account}`;
	return (
		<section className="flex flex-col gap-2.5 rounded-md border p-3">
			<div className="flex items-center gap-2">
				<span className="font-medium">{name}</span>
				<span className={cn("text-xs", ready ? "text-success" : "text-attention")}>
					{ready && agent.authMode === "apiKey" ? "Key saved" : availabilityText(agent.availability)}
				</span>
				{controls}
				{agent.availability.status === "unknown" ? (
					<Button variant="ghost" size="sm" className="ml-auto" onClick={() => void refreshAgents()}>
						Check again
					</Button>
				) : null}
			</div>
			<CliUpdates agent={agent.kind} />
			{agent.authModes.length > 1 ? (
				<Tabs
					value={agent.authMode}
					onValueChange={(value) => {
						const mode = agent.authModes.find((item) => item === value);
						if (mode !== undefined) void setAgentAuthMode(agent.kind, mode);
					}}
				>
					<TabsList aria-label={`${name} sign-in`} className="w-full">
						{agent.authModes.map((mode) => (
							<TabsTrigger key={mode} value={mode} className="text-xs">
								{mode === "subscription" ? account + " account" : "API key"}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>
			) : null}
			{agent.authMode === "subscription" ? (
				<div className="flex flex-col gap-1.5">
					<div className="flex flex-wrap items-center gap-2">
						{agent.kind === "claude" ? (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button variant="secondary" size="sm">
										{signInLabel}
										<ChevronDownIcon />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start" className="w-72">
									{claudeLoginMethods.map(({ method, label, description }) => (
										<DropdownMenuItem key={method} onSelect={() => void signIn(method)}>
											<div className="flex flex-col">
												<span>{label}</span>
												<span className="text-xs text-muted-foreground">{description}</span>
											</div>
										</DropdownMenuItem>
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						) : (
							<Button variant="secondary" size="sm" onClick={() => void signIn()}>
								{signInLabel}
							</Button>
						)}
						{ready && <SignOut agent={agent} onDone={closeLogin} />}
					</div>
					{login === null ? null : (
						<p className="text-xs break-all text-muted-foreground">
							Finish signing in on the page that opened. If none did,{" "}
							<button
								type="button"
								className="underline underline-offset-2"
								onClick={() => void openExternal(login).catch(() => toast("Could not open the sign-in page."))}
							>
								open the sign-in page
							</button>
							.
						</p>
					)}
					{login !== null && flow === "provider-code" ? (
						<form
							className="flex gap-1.5"
							onSubmit={async (event) => {
								event.preventDefault();
								if (await submitAgentLoginCode(agent.kind, code.trim(), agent.providerInstanceId)) setCode("");
							}}
						>
							<Input
								autoComplete="off"
								value={code}
								onChange={(event) => setCode(event.target.value)}
								placeholder="Code from claude.ai, if it shows one"
								aria-label="Claude sign-in code"
								className="h-8 font-mono"
							/>
							<Button variant="secondary" size="sm" type="submit" disabled={code.trim() === ""}>
								Submit
							</Button>
						</form>
					) : null}
				</div>
			) : (
				<div className="flex flex-col gap-1.5">
					<p className="text-xs text-muted-foreground">
						Octopus reads saved keys when a session starts. If you saved a key in an earlier version, try starting a
						session before replacing it.
					</p>
					<form
						className="flex gap-1.5"
						onSubmit={async (event) => {
							event.preventDefault();
							if (await setAgentApiKey(agent.kind, apiKey.trim())) setApiKey("");
						}}
					>
						<Input
							type="password"
							autoComplete="off"
							value={apiKey}
							onChange={(event) => setApiKey(event.target.value)}
							placeholder={keyHint}
							aria-label={`${name} API key`}
							className="h-8 font-mono"
						/>
						<Button variant="secondary" size="sm" type="submit" disabled={apiKey.trim() === ""}>
							Save key
						</Button>
						{ready || agent.availability.status === "unknown" ? (
							<Button type="button" variant="ghost" size="sm" onClick={() => void removeAgentApiKey(agent.kind)}>
								Remove
							</Button>
						) : null}
					</form>
				</div>
			)}
		</section>
	);
};

const Choice = <A extends string>({
	label,
	options,
	value,
	onChange,
}: {
	readonly label: string;
	readonly options: ReadonlyArray<readonly [A, string]>;
	readonly value: A;
	readonly onChange: (value: A) => void;
}) => (
	<div className="flex items-center justify-between gap-4">
		<span className="text-sm">{label}</span>
		<Tabs
			value={value}
			onValueChange={(next) => {
				const option = options.find(([item]) => item === next);
				if (option !== undefined) onChange(option[0]);
			}}
		>
			<TabsList aria-label={label}>
				{options.map(([option, text]) => (
					<TabsTrigger key={option} value={option} className="px-2.5 text-xs">
						{text}
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	</div>
);

const Appearance = () => {
	const settings = useAppState((current) => current.settings);
	const { theme = "dark", setTheme } = useTheme();
	return (
		<div className="flex flex-col gap-4">
			<Choice
				label="Theme"
				value={theme}
				onChange={setTheme}
				options={[
					["system", "System"],
					["light", "Light"],
					["dark", "Dark"],
				]}
			/>
			<PalettePicker />
			<Choice<Settings["fontSize"]>
				label="Text size"
				value={settings.fontSize}
				onChange={(fontSize) => updateSettings({ fontSize })}
				options={[
					["small", "Small"],
					["default", "Default"],
					["large", "Large"],
				]}
			/>
		</div>
	);
};

const Notifications = () => {
	const settings = useAppState((current) => current.settings);
	return (
		<div className="flex flex-col gap-4">
			<p className="text-xs text-muted-foreground">
				When Octopus is in the background and a turn finishes or an agent needs approval.
			</p>
			<div className="flex items-center justify-between gap-4">
				<Label htmlFor="notify-desktop" className="text-sm text-foreground">
					Show a desktop notification
				</Label>
				<Switch
					id="notify-desktop"
					checked={settings.desktopNotifications}
					onCheckedChange={(desktopNotifications) => updateSettings({ desktopNotifications })}
				/>
			</div>
			<div className="flex items-center justify-between gap-4">
				<Label htmlFor="notify-sound" className="text-sm text-foreground">
					Play a sound
				</Label>
				<div className="flex items-center gap-2">
					<Button size="sm" variant="ghost" onClick={playChime}>
						Play
					</Button>
					<Switch id="notify-sound" checked={settings.sound} onCheckedChange={(sound) => updateSettings({ sound })} />
				</div>
			</div>
		</div>
	);
};

function CliUpdates({ agent }: { agent: AgentInfo["kind"] }) {
	const [status, setStatus] = useState<CliStatus | null>(null);
	const [pending, setPending] = useState<"check" | "update" | null>("check");

	useEffect(() => {
		if (pending !== "check") return;
		let active = true;
		void callDaemon((d) => d.providerCli({ agent, updateFrom: null }))
			.then(
				(result) => {
					if (active) setStatus(result);
				},
				() => {
					if (active) setStatus(null);
				},
			)
			.finally(() => {
				if (active) setPending(null);
			});
		return () => {
			active = false;
		};
	}, [agent, pending]);
	const update = async () => {
		if (!status?.installed || pending) return;
		setPending("update");
		try {
			const result = await callDaemon((d) => d.providerCli({ agent, updateFrom: status.installed }));
			setStatus(result);
			if (result.state === "current") await refreshAgents();
		} catch {
			setStatus({ ...status, state: "failed" });
		} finally {
			setPending(null);
		}
	};
	const available = status?.state === "available";
	const label =
		pending === "update"
			? "Updating…"
			: pending
				? "Checking…"
				: available
					? `→ ${status.latest}${status.method === "manual" ? " · Update with your installer" : ""}`
					: status?.state === "current"
						? "Up to date"
						: status?.state === "missing"
							? "Not installed"
							: status?.state === "busy"
								? "CLI in use. Close provider sessions before updating."
								: status?.state === "failed"
									? "Update could not be verified."
									: "Could not check for updates.";
	return (
		<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
			<span role="status">
				CLI {status?.installed} {label}
			</span>
			{available && status.method !== "manual" ? (
				<Button
					className="ml-auto rounded-sm"
					variant="secondary"
					size="xs"
					disabled={!!pending}
					onClick={() => void update()}
				>
					Update
				</Button>
			) : (
				<Button
					className="ml-auto rounded-sm"
					variant="ghost"
					size="xs"
					disabled={!!pending}
					onClick={() => {
						setPending("check");
					}}
				>
					Check again
				</Button>
			)}
		</div>
	);
}
