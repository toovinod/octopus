"use client";

import {
	openDialog,
	refreshAgents,
	removeAgentApiKey,
	setAgentApiKey,
	setAgentAuthMode,
	startAgentLogin,
	submitAgentLoginCode,
	toast,
	updateSettings,
	useAppState,
} from "../lib/store.ts";
import type { AgentAvailability, AgentInfo } from "@repo/contracts/AgentSession";
import { Tabs, TabsList, TabsTrigger } from "@repo/ui/components/tabs";
import type { Settings } from "../lib/settings.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@repo/ui/components/dialog";
import { openExternal, playChime } from "../lib/desktop.ts";
import { Switch } from "@repo/ui/components/switch";
import { Button } from "@repo/ui/components/button";
import { Input } from "@repo/ui/components/input";
import { Label } from "@repo/ui/components/label";
import { PalettePicker } from "./PalettePicker.tsx";
import { useTheme } from "next-themes";
import { useState } from "react";
import { cn } from "@repo/ui/lib/utils";

import { Responsiveness } from "./Responsiveness.tsx";
import { Activity } from "lucide-react";
import { Updates } from "./Updates.tsx";
import { Download, Bell, MessagesSquare, Palette, PanelsTopLeft, Search, TerminalSquare, Workflow } from "lucide-react";

const sections = [
	["accounts", "Providers", Workflow, "accounts claude codex subscription sign in login api key"],
	["appearance", "Appearance", Palette, "theme dark light palette colors text size font"],
	[
		"chat",
		"Chat",
		MessagesSquare,
		"composer send shortcut enter spelling keyboard reasoning thinking summary lead subagent",
	],
	["notifications", "Notifications", Bell, "alerts desktop sound chime"],
	["diff", "Changes", PanelsTopLeft, "git diff split unified files"],
	["terminal", "Terminal", TerminalSquare, "shell font size cursor blink"],
	["performance", "Performance", Activity, "latency metrics diagnostics timings speed startup login shell environment"],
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

function Options({ tab }: { tab: "chat" | "terminal" | "diff" }) {
	const s = useAppState((state) => state.settings);
	return (
		<div className="flex flex-col gap-5 rounded-xl border p-5">
			{tab === "chat" ? (
				<>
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

const Accounts = () => {
	const agents = useAppState((current) => current.agents);
	return (
		<div className="flex flex-col gap-3">
			{agents.length === 0 ? (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					Checking your agents.
					<Button variant="secondary" size="sm" onClick={() => void refreshAgents()}>
						Retry
					</Button>
				</div>
			) : (
				agents.map((agent) => <AgentAccount key={agent.kind} agent={agent} />)
			)}
		</div>
	);
};

const availabilityText = (availability: AgentAvailability) => {
	switch (availability.status) {
		case "ready":
			return availability.account === null ? "Ready" : `Signed in as ${availability.account}`;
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

const AgentAccount = ({ agent }: { readonly agent: AgentInfo }) => {
	const [apiKey, setApiKey] = useState("");
	const [login, setLogin] = useState<string | null>(null);
	const [code, setCode] = useState("");
	const name = agent.kind === "claude" ? "Claude Code" : "Codex";
	const ready = agent.availability.status === "ready";
	return (
		<section className="flex flex-col gap-2.5 rounded-md border p-3">
			<div className="flex items-center gap-2">
				<span className="font-medium">{name}</span>
				<span className={cn("text-xs", ready ? "text-success" : "text-attention")}>
					{ready && agent.authMode === "apiKey" ? "Key saved" : availabilityText(agent.availability)}
				</span>
				{agent.availability.status === "unknown" ? (
					<Button variant="ghost" size="sm" className="ml-auto" onClick={() => void refreshAgents()}>
						Check again
					</Button>
				) : null}
			</div>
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
								{mode === "subscription" ? (agent.kind === "codex" ? "ChatGPT account" : "Claude account") : "API key"}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>
			) : null}
			{agent.authMode === "subscription" ? (
				<div className="flex flex-col gap-1.5">
					<Button
						variant="secondary"
						size="sm"
						className="self-start"
						onClick={async () => {
							const started = await startAgentLogin(agent.kind);
							if (started === null) return;
							setLogin(started.authUrl);
							// claude opens the browser itself. Codex leaves it to us.
							if (agent.kind === "codex") {
								openExternal(started.authUrl).catch(() =>
									toast("Could not open the sign-in page. Open the link below instead."),
								);
							}
						}}
					>
						{agent.kind === "codex" ? "Sign in with ChatGPT" : "Sign in with Claude"}
					</Button>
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
					{login !== null && agent.kind === "claude" ? (
						<form
							className="flex gap-1.5"
							onSubmit={async (event) => {
								event.preventDefault();
								if (await submitAgentLoginCode(agent.kind, code.trim())) setCode("");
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
							placeholder={agent.kind === "claude" ? "sk-ant-..." : "sk-..."}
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
