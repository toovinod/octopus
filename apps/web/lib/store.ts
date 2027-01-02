import {
	AccountInUseError,
	type AgentAuthMode,
	type AgentInfo,
	type AgentKind,
	type AgentLoginMethod,
	type AgentSession,
	type ImageData,
} from "@repo/contracts/AgentSession";
import {
	applyFontSize,
	defaultSettings,
	loadSettings,
	readStored,
	type Settings,
	saveSettings,
	writeStored,
} from "./settings.ts";
import type { ApprovalDecision, QuestionAnswers, PlanAnswer } from "@repo/contracts/AgentEvent";
import { emptyShelf, loadShelf, saveShelf, movePin, type ThreadShelf } from "./threadShelf.ts";
import { applyEvents, type ChatState, emptyChat, prependEvents } from "./chatReducer.ts";
import { callDaemon, errorMessage, errorTag, followDaemon } from "./daemonRuntime.ts";
import { allComments, keepComments, releaseComments } from "./pendingComments.ts";
import { loginEnvMissing, playChime, showNotification } from "./desktop.ts";
import { saveForReload, takeSavedForReload } from "./keepAcrossReload.ts";
import type { CreateWorkspaceInput } from "@repo/contracts/WorkspaceRpcs";
import { bootErrorMessage, isConnectionDrop } from "./errorMessage.ts";
import { allDrafts, keepDraft, releaseDrafts } from "./drafts.ts";
import type { SessionEvent } from "@repo/contracts/SessionEvent";
import { draftImageOf, type DraftImage } from "./images.ts";
import type { Workspace } from "@repo/contracts/Workspace";
import { ordinaryWorkspace } from "./threadNavigation.ts";
import type { Project } from "@repo/contracts/Project";
import { beginTiming } from "./responsiveness.ts";
import { logWarning } from "./logWarning.ts";
import { shownPause } from "./limitPause.ts";
import { useSyncExternalStore } from "react";
import { toast as showToast } from "sonner";
import { Redacted, Schema } from "effect";

export type PanelTab = "home" | "diff" | "files" | "terminal" | "run" | "pr" | "tasks";

export type DialogState =
	| { readonly kind: "palette" }
	| { readonly kind: "newProject" }
	| { readonly kind: "newWorkspace"; readonly projectId: string }
	| { readonly kind: "removeProject"; readonly projectId: string }
	| { readonly kind: "revert"; readonly sessionId: string; readonly messageId: string }
	| {
			readonly kind: "settings";
			readonly tab:
				| "accounts"
				| "appearance"
				| "notifications"
				| "chat"
				| "diff"
				| "terminal"
				| "updates"
				| "privacy"
				| "performance";
	  }
	| { readonly kind: "workspaceSettings"; readonly workspaceId: string };

export type Attention = "approval" | "done" | "failed" | "paused";

// A message the daemon refused. It stays apart from the draft, so typing on or switching chats never loses it.
export interface FailedSend {
	readonly id: number;
	readonly text: string;
	readonly images: ReadonlyArray<DraftImage>;
	readonly error: string;
}

// A message this window sent while the agent was busy, shown above the composer until its turn starts. The daemon
// stores a message only once the agent takes it, so until then nothing else shows it.
export type QueueChange = { kind: "edit"; text: string } | { kind: "steer" } | { kind: "delete" };
export interface QueuedMessage {
	readonly messageId?: string;
	readonly id: number;
	readonly text: string;
	readonly imageCount: number;
	// The chat's last event when it was sent, so an earlier message with the same text is not taken for it.
	readonly afterSequence: number;
}

export interface AppState {
	readonly connection:
		| { readonly status: "connecting" | "ready" | "reconnecting" }
		| { readonly status: "failed"; readonly message: string };
	// One record per entity, keyed by id. Lists are derived where they are shown.
	readonly projects: Readonly<Record<string, Project>>;
	readonly workspaces: Readonly<Record<string, Workspace>>;
	readonly sessions: Readonly<Record<string, AgentSession>>;
	readonly agents: ReadonlyArray<AgentInfo>;
	// How many sign-ins have ended for each agent, so a form waiting for one knows to close.
	readonly endedLogins: Readonly<Record<AgentKind, number>>;
	// Chats closed as tabs. They stay in the sidebar and reopen as a tab when picked.
	readonly shelf: ThreadShelf;
	readonly closedTabs: ReadonlySet<string>;
	readonly attention: Readonly<Record<string, Attention>>;
	// Keyed by session id, oldest first.
	readonly failedSends: Readonly<Record<string, ReadonlyArray<FailedSend>>>;
	// Keyed by session id, oldest first.
	readonly queued: Readonly<Record<string, ReadonlyArray<QueuedMessage>>>;
	// Keyed by workspace id: how many reverts rewrote its files, so views of them reload.
	readonly reverts: Readonly<Record<string, number>>;
	readonly selectedWorkspaceId: string | null;
	readonly selectedSessionId: string | null;
	// Only the visible chat's events are in memory.
	readonly chat: ChatState | null;
	readonly panel: { readonly open: boolean; readonly tab: PanelTab };
	// A file a link in a chat asked the Files tab to show. The tab takes it, so it opens once.
	readonly fileRequest: { readonly workspaceId: string; readonly path: string } | null;
	readonly dialog: DialogState | null;
	readonly settings: Settings;
}

let state: AppState = {
	connection: { status: "connecting" },
	projects: {},
	workspaces: {},
	sessions: {},
	agents: [],
	endedLogins: { claude: 0, codex: 0 },
	shelf: emptyShelf,
	closedTabs: new Set(),
	attention: {},
	failedSends: {},
	queued: {},
	reverts: {},
	selectedWorkspaceId: null,
	selectedSessionId: null,
	chat: null,
	panel: { open: false, tab: "home" },
	fileRequest: null,
	dialog: null,
	settings: defaultSettings,
};

const listeners = new Set<() => void>();

export const getState = () => state;

const setState = (update: (current: AppState) => Partial<AppState>) => {
	state = { ...state, ...update(state) };
	for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

// Selectors must return a value already in the state, or a primitive, so React can skip unchanged renders.
export const useAppState = <A>(select: (current: AppState) => A): A =>
	useSyncExternalStore(
		subscribe,
		() => select(state),
		() => select(state),
	);

const byId = <A extends { readonly id: string }>(items: ReadonlyArray<A>) =>
	Object.fromEntries(items.map((item) => [item.id, item]));

const without = <A>(record: Readonly<Record<string, A>>, key: string) => {
	const { [key]: _, ...rest } = record;
	return rest;
};

export const toast = (text: string, tone: "error" | "info" = "error") =>
	tone === "error" ? showToast.error(text) : showToast(text);

// Runs a daemon call and shows its error as a toast. Returns null when it failed.
const attempt = <A>(run: () => Promise<A>): Promise<A | null> =>
	run().catch((error: unknown) => {
		toast(errorMessage(error));
		return null;
	});

// Data

const LAST_WORKSPACE_KEY = "octopus.lastWorkspace";

// Without storage the app opens the first workspace next time, which is fine.
const rememberWorkspace = (workspaceId: string) => writeStored(LAST_WORKSPACE_KEY, workspaceId);

export const refreshAgents = async () => {
	const agents = await attempt(() => callDaemon((daemon) => daemon.listAgents()));
	if (agents !== null) setState(() => ({ agents }));
};

// The lists replace what was held, so a reload after a reconnect also drops what was deleted meanwhile.
const loadProjects = async () => {
	const projects = await callDaemon((daemon) => daemon.listProjects());
	// Fetch session metadata in one indexed join while workspaces check their Git state.
	const [groups, allSessions] = await Promise.all([
		Promise.all(projects.map((project) => callDaemon((daemon) => daemon.listWorkspaces({ projectId: project.id })))),
		callDaemon((daemon) => daemon.listActiveSessions()),
	]);
	const workspaces = groups.flat();
	const active = new Set(workspaces.filter((row) => row.status === "active").map((row) => row.id));
	const sessions = allSessions.filter((session) => active.has(session.workspaceId));
	const sessionIds = new Set(sessions.map((session) => session.id));
	const before = state.sessions;
	const kept = <A>(record: Readonly<Record<string, A>>) =>
		Object.fromEntries(Object.entries(record).filter(([sessionId]) => sessionIds.has(sessionId)));
	const selectionGone =
		(state.selectedWorkspaceId !== null &&
			!workspaces.some((workspace) => workspace.id === state.selectedWorkspaceId)) ||
		(state.selectedSessionId !== null && !sessionIds.has(state.selectedSessionId));
	setState((current) => ({
		projects: byId(projects),
		workspaces: byId(workspaces),
		sessions: byId(sessions),
		attention: kept(current.attention),
		queued: kept(current.queued),
		closedTabs: new Set([...current.closedTabs].filter((sessionId) => sessionIds.has(sessionId))),
		...(selectionGone ? { selectedWorkspaceId: null, selectedSessionId: null } : {}),
	}));
	if (selectionGone) closeChat();
	// After an outage the watch missed what changed meanwhile, so the reload raises the attention it would have,
	// with one alert for all of it rather than a chime per chat.
	const noticed = sessions.flatMap((session) => {
		const prior = before[session.id];
		const attention = prior === undefined ? null : markAttention(prior, session);
		return attention === null ? [] : [{ session, attention }];
	});
	const [first] = noticed;
	if (first === undefined) return;
	if (noticed.length === 1) alertUser(first.session.id, sessionTitle(first.session), ATTENTION_BODIES[first.attention]);
	else alertUser(first.session.id, "Octopus", `${noticed.length} chats need your attention.`);
};

export const boot = async () => {
	const settings = loadSettings();
	applyFontSize(settings);
	const shelf = loadShelf();
	setState(() => ({ settings, shelf, closedTabs: new Set([...shelf.closed, ...shelf.archive]) }));
	const loaded = await loadProjects().then(
		() => {
			setState(() => ({ connection: { status: "ready" } }));
			return true;
		},
		(error: unknown) => {
			setState(() => ({ connection: { status: "failed", message: bootErrorMessage(error) } }));
			return false;
		},
	);
	if (!loaded) return;
	restoreAfterReload();
	addEventListener("pagehide", saveBeforeReload);
	warnIfLoginEnvMissing();
	// Checking the agents starts their CLIs and reads the keychain, so it never holds up files, terminals or history.
	void refreshAgents();
	watchSessions();
	watchAgentLogins();
	const remembered = readStored(LAST_WORKSPACE_KEY);
	const active = Object.values(state.workspaces).filter((workspace) => workspace.status === "active");
	const start = active.find((workspace) => workspace.id === remembered) ?? active[0];
	if (start !== undefined) selectWorkspace(start.id);
};

const imageDataOf = ({ mediaType, base64 }: ImageData) => ({ mediaType, base64 });

// What lives only in memory and a reload would lose, as when restarting the daemon reloads the window.
const saveBeforeReload = () =>
	saveForReload({
		drafts: Object.fromEntries(
			[...allDrafts()].map(([sessionId, draft]) => [
				sessionId,
				{ text: draft.text, images: draft.images.map(imageDataOf) },
			]),
		),
		comments: Object.fromEntries(allComments()),
		failedSends: Object.fromEntries(
			Object.entries(state.failedSends).map(([sessionId, sends]) => [
				sessionId,
				sends.map(({ text, images, error }) => ({ text, images: images.map(imageDataOf), error })),
			]),
		),
	});

// Only for chats and workspaces the daemon still lists.
const restoreAfterReload = () => {
	const saved = takeSavedForReload();
	if (saved === null) return;
	const live = (sessionId: string) => state.sessions[sessionId] !== undefined;
	for (const [sessionId, draft] of Object.entries(saved.drafts)) {
		if (live(sessionId)) keepDraft(sessionId, { text: draft.text, images: draft.images.map(draftImageOf) });
	}
	for (const [workspaceId, comments] of Object.entries(saved.comments)) {
		if (state.workspaces[workspaceId]?.status === "active") keepComments(workspaceId, comments);
	}
	const failedSends = Object.entries(saved.failedSends)
		.filter(([sessionId]) => live(sessionId))
		.map(([sessionId, sends]) => [
			sessionId,
			sends.map((send) => ({ ...send, id: nextFailedSend++, images: send.images.map(draftImageOf) })),
		]);
	setState((current) => ({ failedSends: { ...current.failedSends, ...Object.fromEntries(failedSends) } }));
};

// Without the login shell's PATH, agents, git and gh can seem missing, and the reason would be invisible.
const warnIfLoginEnvMissing = () =>
	void loginEnvMissing().then(
		(missing) => {
			if (missing) {
				toast(
					"Octopus could not read your login shell's environment, so agents, git and gh may not be found. Check that your shell starts without errors, then restart Octopus.",
				);
			}
		},
		(error: unknown) => logWarning("Could not ask the desktop shell about the login environment", error),
	);

export { isConnectionDrop };

// Exponential from half a second, capped at 30 s. The jitter keeps windows from retrying in lockstep.
export const reconnectDelay = (attempt: number, random: () => number = Math.random) =>
	Math.min(30_000, 500 * 2 ** attempt) * (0.5 + random() / 2);

// One toast for the whole outage. Sonner replaces a toast that has the same id.
const CONNECTION_TOAST = "daemon-connection";

// Session changes from every workspace. They drive status dots, tab badges and notifications.
// The subscription starts with a snapshot. Replaying identical rows would copy the
// entire session map and rebuild the sidebar once per thread.
const sameSession = (a: AgentSession, b: AgentSession) =>
	a.updatedAt === b.updatedAt &&
	a.status === b.status &&
	a.title === b.title &&
	a.model === b.model &&
	a.effort === b.effort &&
	a.mode === b.mode &&
	a.authMode === b.authMode &&
	a.nativeSessionId === b.nativeSessionId &&
	a.workspaceId === b.workspaceId &&
	a.agent === b.agent &&
	a.quiet?.since === b.quiet?.since &&
	a.limitPause?.since === b.limitPause?.since &&
	a.limitPause?.state === b.limitPause?.state &&
	a.limitPause?.continueAtReset === b.limitPause?.continueAtReset &&
	a.createdAt === b.createdAt;

const watchSessions = () => {
	followDaemon((daemon) => daemon.watchSessions(), {
		onItem: (session) => {
			const before = state.sessions[session.id];
			// The watch opens with a snapshot that can overlap changes it also sends, and the lists loaded at
			// boot can be newer than either. Never step a session back to an older state.
			if (before && (session.updatedAt < before.updatedAt || sameSession(before, session))) return;
			setState((current) => ({ sessions: { ...current.sessions, [session.id]: session } }));
			// A chat that stopped working has started or dropped every queued message.
			if (!isWorking(session)) clearQueued(session.id);
			if (before !== undefined) noticeChange(before, session);
		},
		onEnd: (error) => {
			// The daemon ended the watch itself, which only happens when it shuts down.
			if (error === null) return;
			if (!isConnectionDrop(error)) {
				toast("Chat status stopped updating. Restart Octopus to see it again.");
				return;
			}
			setState(() => ({ connection: { status: "reconnecting" } }));
			showToast.loading("Lost the connection to the daemon. Reconnecting.", {
				id: CONNECTION_TOAST,
				duration: Number.POSITIVE_INFINITY,
			});
			reconnect(0);
		},
	});
};

// A sign-in finishes in the browser, so the account list refreshes when the agent says it ended.
// A dropped socket ends this watch too, and the reconnect in watchSessions starts it again.
const watchAgentLogins = () => {
	followDaemon((daemon) => daemon.watchAgentLogins(), {
		onItem: ({ agent, action, success }) => {
			const name = agent === "claude" ? "Claude Code" : "Codex";
			if (action === "signOut") {
				// Whoever asked for it already sees why it failed.
				if (success) toast(`Signed out of ${name}.`, "info");
			} else {
				setState(({ endedLogins }) => ({ endedLogins: { ...endedLogins, [agent]: endedLogins[agent] + 1 } }));
				if (success) toast(`Signed in to ${name}.`, "info");
				else toast(`The ${name} sign-in did not finish. Try again.`);
			}
			void refreshAgents();
		},
		onEnd: (error) => {
			// The daemon ended it by shutting down, or the socket dropped and watchSessions reconnects both.
			if (error === null || isConnectionDrop(error)) return;
			toast("Sign-in results stopped arriving. Restart Octopus to see them again.");
		},
	});
};

// Reloads the lists the watch kept fresh, then watches again. The reload is what proves the daemon is back.
const reconnect = (attempt: number) => {
	setTimeout(() => {
		loadProjects().then(
			() => {
				setState(() => ({ connection: { status: "ready" } }));
				showToast.success("Reconnected to the daemon.", { id: CONNECTION_TOAST, duration: 4000 });
				watchSessions();
				watchAgentLogins();
			},
			(error: unknown) => {
				if (isConnectionDrop(error)) {
					reconnect(attempt + 1);
					return;
				}
				setState(() => ({ connection: { status: "failed", message: bootErrorMessage(error) } }));
				showToast.dismiss(CONNECTION_TOAST);
			},
		);
	}, reconnectDelay(attempt));
};

const ATTENTION_BODIES = {
	approval: "The agent needs your approval.",
	done: "The turn finished.",
	failed: "The turn failed.",
	paused: "Usage limit reached.",
} satisfies Record<Attention, string>;

// Marks a chat whose change needs the user, unless they are looking at it. Returns what it needs, or null.
const markAttention = (before: AgentSession, after: AgentSession): Attention | null => {
	const attention: Attention | null =
		after.status === "awaitingApproval" && before.status !== "awaitingApproval"
			? "approval"
			: before.status === "running" && after.status === "idle"
				? "done"
				: after.status === "failed" && before.status !== "failed"
					? shownPause(after)
						? "paused"
						: "failed"
					: null;
	if (attention === null) return null;
	const visible = state.selectedSessionId === after.id && document.visibilityState === "visible";
	if (!visible && !state.shelf.unread.includes(after.id)) changeShelf({ unread: [after.id, ...state.shelf.unread] });
	if (!visible) setState((current) => ({ attention: { ...current.attention, [after.id]: attention } }));
	return attention;
};

// A notification and a chime while the window is in the background. Coming back opens the chat named.
const alertUser = (sessionId: string, title: string, body: string) => {
	if (document.hasFocus()) return;
	lastNotified = sessionId;
	const { settings } = state;
	if (settings.desktopNotifications) void showNotification(title, body);
	if (settings.sound) playChime();
};

const noticeChange = (before: AgentSession, after: AgentSession) => {
	const attention = markAttention(before, after);
	if (attention !== null) alertUser(after.id, sessionTitle(after), ATTENTION_BODIES[attention]);
};

// The desktop notification cannot report a click, so the chat that notified last opens when the window comes back.
let lastNotified: string | null = null;

export const onWindowFocus = () => {
	const sessionId = lastNotified;
	lastNotified = null;
	if (sessionId !== null && state.sessions[sessionId] !== undefined) selectSession(sessionId);
};

export const sessionTitle = (session: AgentSession) =>
	session.title ?? `${session.agent === "claude" ? "Claude" : "Codex"} chat`;

// Projects

export const addProject = async (path: string, git?: "initialize" | "withoutGit") => {
	const project = await callDaemon((daemon) => daemon.addProject({ path, ...(git ? { [git]: true } : {}) }));
	setState((current) => ({ projects: { ...current.projects, [project.id]: project } }));
	return project;
};

// Turns a folder project into a Git project in place. Its workspaces gain a branch, so they are read again.
export const initializeGit = async (project: Project) => {
	await addProject(project.path, "initialize");
	const workspaces = await callDaemon((daemon) => daemon.listWorkspaces({ projectId: project.id }));
	setState((current) => ({
		workspaces: { ...current.workspaces, ...Object.fromEntries(workspaces.map((w) => [w.id, w])) },
	}));
};

export const isFolderWorkspace = (current: AppState, workspaceId: string | undefined) =>
	current.projects[current.workspaces[workspaceId ?? ""]?.projectId ?? ""]?.kind === "folder";

export const createProject = async (parentPath: string, name: string) => {
	const project = await callDaemon((daemon) => daemon.createProject({ parentPath, name }));
	setState((current) => ({ projects: { ...current.projects, [project.id]: project } }));
	return project;
};

// The daemon refuses while the project has active workspaces, so only archived ones and their chats remain here.
export const removeProject = async (projectId: string) => {
	const done = await attempt(() => callDaemon((daemon) => daemon.removeProject({ projectId })));
	if (done === null) return false;
	const removed = new Set(
		Object.values(state.workspaces)
			.filter((workspace) => workspace.projectId === projectId)
			.map((workspace) => workspace.id),
	);
	const kept = <A>(record: Readonly<Record<string, A>>, workspaceOf: (key: string) => string | undefined) =>
		Object.fromEntries(Object.entries(record).filter(([key]) => !removed.has(workspaceOf(key) ?? "")));
	const sessionWorkspace = (sessionId: string) => state.sessions[sessionId]?.workspaceId;
	const selectionRemoved = state.selectedWorkspaceId !== null && removed.has(state.selectedWorkspaceId);
	for (const [sessionId, sends] of Object.entries(state.failedSends)) {
		if (removed.has(sessionWorkspace(sessionId) ?? "")) releaseImages(sends.flatMap((send) => send.images));
	}
	releaseDrafts(Object.keys(state.sessions).filter((sessionId) => removed.has(sessionWorkspace(sessionId) ?? "")));
	releaseComments(removed);
	setState((current) => ({
		projects: without(current.projects, projectId),
		workspaces: kept(current.workspaces, (workspaceId) => workspaceId),
		sessions: kept(current.sessions, sessionWorkspace),
		attention: kept(current.attention, sessionWorkspace),
		failedSends: kept(current.failedSends, sessionWorkspace),
		queued: kept(current.queued, sessionWorkspace),
		closedTabs: new Set([...current.closedTabs].filter((sessionId) => !removed.has(sessionWorkspace(sessionId) ?? ""))),
		...(selectionRemoved ? { selectedWorkspaceId: null, selectedSessionId: null } : {}),
	}));
	if (selectionRemoved) closeChat();
	return true;
};

export const setProjectTrust = async (projectId: string, trusted: boolean) => {
	const before = state.projects[projectId];
	if (before === undefined) return;
	// Optimistic: the switch moves at once and moves back if the daemon refuses.
	setState((current) => ({ projects: { ...current.projects, [projectId]: { ...before, trusted } } }));
	const saved = await attempt(() => callDaemon((daemon) => daemon.setProjectTrust({ projectId, trusted })));
	setState((current) => {
		const now = current.projects[projectId];
		if (now === undefined) return {};
		return { projects: { ...current.projects, [projectId]: saved ?? { ...now, trusted: before.trusted } } };
	});
};

export const updateProjectScripts = async (projectId: string, setupScript: string | null, runScript: string | null) => {
	const saved = await callDaemon((daemon) => daemon.updateProjectScripts({ projectId, setupScript, runScript }));
	setState((current) => ({ projects: { ...current.projects, [projectId]: saved } }));
	return saved;
};

// Workspaces

// Creating a chat or workspace takes a moment. If the user picked something else meanwhile, the new one waits in the
// sidebar instead of pulling them back.
const currentSelection = () => `${state.selectedWorkspaceId} ${state.selectedSessionId}`;

export const startCurrentThread = () => {
	const current = state.selectedWorkspaceId ? state.workspaces[state.selectedWorkspaceId] : undefined;
	if (current?.status === "active" && ordinaryWorkspace(current)) return void newChat(current.id);
	const projectId =
		current?.projectId ?? Object.values(state.projects).sort((a, b) => a.name.localeCompare(b.name))[0]?.id;
	if (!projectId) return openDialog({ kind: "newProject" });
	void attempt(() => startFolderThread(projectId));
};
const openingFolders = new Map<string, Promise<string | null>>();
export const startFolderThread = (projectId: string) => {
	const pending = openingFolders.get(projectId);
	if (pending) return pending;
	const start = openFolder(projectId).finally(() => openingFolders.delete(projectId));
	openingFolders.set(projectId, start);
	return start;
};
const openFolder = async (projectId: string) => {
	const active = Object.values(state.workspaces).find(
		(w) => w.projectId === projectId && w.kind === "inPlace" && w.status === "active",
	);
	const folder = active ?? (await createWorkspace({ kind: "inPlace", projectId }));
	return newChat(folder.id);
};

export const createWorkspace = async (input: CreateWorkspaceInput) => {
	const selection = currentSelection();
	const workspace = await callDaemon((daemon) => daemon.createWorkspace(input));
	setState((current) => ({ workspaces: { ...current.workspaces, [workspace.id]: workspace } }));
	if (currentSelection() === selection) selectWorkspace(workspace.id);
	return workspace;
};

// Fails with the daemon's error, so the caller can offer to force past unsaved work.
export const archiveWorkspace = async (workspaceId: string, force: boolean) => {
	const archived = await callDaemon((daemon) => daemon.archiveWorkspace({ workspaceId, force }));
	releaseDrafts(
		Object.values(state.sessions)
			.filter((session) => session.workspaceId === workspaceId)
			.map((session) => session.id),
	);
	releaseComments([workspaceId]);
	setState((current) => ({
		workspaces: { ...current.workspaces, [workspaceId]: archived },
		...(current.selectedWorkspaceId === workspaceId ? { selectedWorkspaceId: null, selectedSessionId: null } : {}),
	}));
	if (state.selectedSessionId === null) closeChat();
};

// Brings an archived workspace back and opens it, with the chats it had.
export const unarchiveWorkspace = async (workspaceId: string) => {
	const restored = await attempt(() => callDaemon((daemon) => daemon.unarchiveWorkspace({ workspaceId })));
	if (restored === null) return;
	const sessions = await attempt(() => callDaemon((daemon) => daemon.listSessions({ workspaceId })));
	setState((current) => ({
		workspaces: { ...current.workspaces, [workspaceId]: restored },
		sessions: { ...current.sessions, ...byId(sessions ?? []) },
	}));
	selectWorkspace(workspaceId);
};

export const isUnsavedWorkError = (error: unknown) => errorTag(error) === "WorkspaceHasUnsavedWorkError";

export const updateWorkspace = (workspace: Workspace) =>
	setState((current) => ({ workspaces: { ...current.workspaces, [workspace.id]: workspace } }));

export const workspaceTabs = (
	sessions: AppState["sessions"],
	closedTabs: AppState["closedTabs"],
	workspaceId: string,
) =>
	Object.values(sessions)
		.filter((session) => session.workspaceId === workspaceId && !closedTabs.has(session.id))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

// The chats in a workspace that are working or waiting on the user mid-turn, as one string so it can be selected.
export const workingChats = (
	sessions: ReadonlyArray<Pick<AgentSession, "id" | "workspaceId" | "status">>,
	workspaceId: string,
) =>
	sessions
		.filter(
			(session) =>
				session.workspaceId === workspaceId && (session.status === "running" || session.status === "awaitingApproval"),
		)
		.map((session) => session.id)
		.sort()
		.join(" ");

export const selectWorkspace = (workspaceId: string) => {
	rememberWorkspace(workspaceId);
	const first = workspaceTabs(state.sessions, state.closedTabs, workspaceId)[0];
	setState(() => ({ selectedWorkspaceId: workspaceId }));
	if (first === undefined) {
		setState(() => ({ selectedSessionId: null }));
		closeChat();
	} else {
		selectSession(first.id);
	}
};

// Sessions

const changeShelf = (changes: Partial<ThreadShelf>) => {
	const shelf = { ...state.shelf, ...changes };
	saveShelf(shelf);
	setState(() => ({ shelf }));
};
export const pinThread = (id: string, before?: string) => {
	if (!state.sessions[id] || state.shelf.archive.includes(id)) return;
	changeShelf({ pins: movePin(state.shelf.pins, id, before) });
};
export const unpinThread = (id: string) => changeShelf({ pins: state.shelf.pins.filter((pin) => pin !== id) });
export const reopenThread = () => {
	const id = state.shelf.closed.find(
		(id) => state.sessions[id] && state.workspaces[state.sessions[id].workspaceId]?.status === "active",
	);
	if (id) selectSession(id);
};
export const archiveThreads = (ids: readonly string[]) => {
	const selected = new Set(ids.filter((id) => state.sessions[id] && !isWorking(state.sessions[id])));
	if (!selected.size) return;
	const keep = (id: string) => !selected.has(id);
	const { pins, closed, archive } = state.shelf;
	changeShelf({
		pins: pins.filter(keep),
		closed: closed.filter(keep),
		archive: [...selected, ...archive.filter(keep)],
	});
	setState((current) => ({ closedTabs: new Set([...current.closedTabs, ...selected]) }));
	if (state.selectedSessionId && selected.has(state.selectedSessionId) && state.selectedWorkspaceId)
		selectWorkspace(state.selectedWorkspaceId);
};
export const selectSession = (sessionId: string) => {
	const session = state.sessions[sessionId];
	if (session === undefined) return;
	const { archive, closed, unread } = state.shelf;
	if (archive.includes(sessionId) || closed.includes(sessionId) || unread.includes(sessionId)) {
		const keep = (id: string) => id !== sessionId;
		changeShelf({ archive: archive.filter(keep), closed: closed.filter(keep), unread: unread.filter(keep) });
	}
	setState((current) => {
		const closedTabs = new Set(current.closedTabs);
		closedTabs.delete(sessionId);
		return {
			selectedWorkspaceId: session.workspaceId,
			selectedSessionId: sessionId,
			closedTabs,
			attention: without(current.attention, sessionId),
		};
	});
	rememberWorkspace(session.workspaceId);
	if (state.chat?.sessionId !== sessionId) void openChat(sessionId);
};

// Task sessions and isolated workspaces can be created outside this window.
export const openTaskSession = async (sourceId: string, workspaceId: string, sessionId: string | null) => {
	const source = state.workspaces[sourceId];
	if (!source) throw new Error("Task workspace unavailable.");
	const selection = currentSelection();
	const workspaces = await callDaemon((d) => d.listWorkspaces({ projectId: source.projectId }));
	const workspace = workspaces.find((w) => w.id === workspaceId && w.status === "active");
	if (!workspace) throw new Error("Execution workspace unavailable.");
	const sessions = await callDaemon((d) => d.listSessions({ workspaceId }));
	if (sessionId && !sessions.some((s) => s.id === sessionId)) throw new Error("Task session unavailable.");
	if (selection !== currentSelection()) return;
	setState((current) => ({
		workspaces: { ...current.workspaces, [workspaceId]: workspace },
		sessions: { ...current.sessions, ...byId(sessions) },
	}));
	if (sessionId) selectSession(sessionId);
	else selectWorkspace(workspaceId);
};

const defaultChoice = (agents: ReadonlyArray<AgentInfo>, preferred?: AgentKind) => {
	const { settings } = state;
	const agent =
		agents.find((info) => info.kind === (preferred ?? settings.lastAgent)) ??
		agents.find((info) => info.availability.status === "ready") ??
		agents[0];
	if (agent === undefined) return null;
	const model =
		agent.models.find((item) => item.id === settings.lastModel) ??
		agent.models.find((item) => item.id === agent.defaultModel);
	return model === undefined ? null : { agent, model };
};

// Returns the new chat's session id, or null after telling the user why none was created.
export const newChat = async (
	workspaceId = state.selectedWorkspaceId,
	agentKind?: AgentKind,
	selectionModel?: { id: string; effort: string | null },
): Promise<string | null> => {
	if (workspaceId === null) {
		toast("Pick a workspace first.", "info");
		return null;
	}
	const selection = currentSelection();
	const projectId = state.workspaces[workspaceId]?.projectId;
	if (!projectId) return null;
	const registry = await attempt(() => callDaemon((daemon) => daemon.providerRegistry({ version: 2, projectId })));
	if (!registry) return null;
	const eligible = state.agents.filter((a) =>
		registry.instances.some(
			(p) =>
				p.agent === a.kind && p.billing === a.authMode && p.enabled && (!p.id || p.id === `${a.kind}:${a.authMode}`),
		),
	);
	const preferred = registry.instances.find((p) => p.preferred);
	if (!agentKind && preferred?.id.includes(":subscription:")) {
		const info = await attempt(() => callDaemon((d) => d.providerCapabilities({ version: 2, projectId })));
		const account = info?.agents.find((a) => a.providerInstanceId === preferred.id);
		if (account?.availability.status !== "ready") {
			toast("Sign in to the preferred provider account in Settings.");
			return null;
		}
		eligible.unshift(account);
	}
	if (
		!agentKind &&
		preferred &&
		!eligible.some((a) => a.kind === preferred.agent && a.authMode === preferred.billing)
	) {
		toast("The preferred provider instance is unavailable. Check Settings.");
		return null;
	}
	const choice = defaultChoice(eligible, preferred?.agent);
	const agent = agentKind === undefined ? choice?.agent : eligible.find((info) => info.kind === agentKind);
	const model =
		agent === undefined
			? undefined
			: selectionModel
				? agent.models.find((item) => item.id === selectionModel.id)
				: agent.kind === choice?.agent.kind
					? choice.model
					: agent.models.find((item) => item.id === agent.defaultModel);
	if (agent === undefined || model === undefined) {
		toast("No agent is available. Check Settings.", "info");
		return null;
	}
	const session = await attempt(() =>
		callDaemon((daemon) =>
			daemon.createSession({
				providerInstanceId: agent.providerInstanceId ?? `${agent.kind}:${agent.authMode}`,
				workspaceId,
				agent: agent.kind,
				model: model.id,
				effort: selectionModel ? selectionModel.effort : model.defaultEffort,
			}),
		),
	);
	if (session === null) return null;
	setState((current) => ({ sessions: { ...current.sessions, [session.id]: session } }));
	if (currentSelection() === selection) selectSession(session.id);
	return session.id;
};

// A reply can land after a newer watch update, so it never steps the session back. A refusal undoes only the
// fields the change touched, keeping status updates that arrived meanwhile.
const settleSession = (sessionId: string, saved: AgentSession | null, undo: Partial<AgentSession>) =>
	setState((current) => {
		const now = current.sessions[sessionId];
		if (now === undefined) return {};
		if (saved !== null && saved.updatedAt < now.updatedAt) return {};
		return { sessions: { ...current.sessions, [sessionId]: saved ?? { ...now, ...undo } } };
	});

// Continue now. The watch shows the chat running again.
export const continueSession = (sessionId: string) =>
	attempt(() => callDaemon((daemon) => daemon.continueSession({ sessionId })));

export const setContinueAtReset = async (sessionId: string, enabled: boolean) =>
	settleSession(
		sessionId,
		await attempt(() => callDaemon((daemon) => daemon.setContinueAtReset({ sessionId, enabled }))),
		{},
	);

const copying = new Set<string>();
export async function copyThread(sessionId: string, branch?: { messageId: string; text: string }) {
	if (copying.has(sessionId)) return;
	copying.add(sessionId);
	const selection = currentSelection();
	try {
		const session = await attempt(() =>
			callDaemon((d) => d.forkSession({ sessionId, beforeMessageId: branch?.messageId ?? null })),
		);
		if (!session) return;
		if (branch) keepDraft(session.id, { text: branch.text, images: [] });
		setState((current) => ({ sessions: { ...current.sessions, [session.id]: session } }));
		if (selection === currentSelection()) selectSession(session.id);
		toast(
			"Copied text only. The new agent receives up to 40 recent messages (48k characters). Files are unchanged.",
			"info",
		);
	} finally {
		copying.delete(sessionId);
	}
}

export const renameSession = async (sessionId: string, title: string) => {
	const before = state.sessions[sessionId];
	if (before === undefined) return;
	setState((current) => ({
		sessions: { ...current.sessions, [sessionId]: { ...before, title: title.trim() || null } },
	}));
	const saved = await attempt(() => callDaemon((daemon) => daemon.renameSession({ sessionId, title })));
	settleSession(sessionId, saved, { title: before.title });
};

// For the composer's suggestions. Null when the call failed, after a toast says why.
export const listSessionCommands = (sessionId: string) =>
	attempt(() => callDaemon((daemon) => daemon.listSessionCommands({ sessionId })));

export const searchFiles = (workspaceId: string, query: string) =>
	attempt(() => callDaemon((daemon) => daemon.searchFiles({ workspaceId, query })));

export const updateSessionSettings = async (
	sessionId: string,
	changes: Partial<Pick<AgentSession, "agent" | "model" | "effort" | "mode" | "providerInstanceId">>,
) => {
	const before = state.sessions[sessionId];
	if (before === undefined) return false;
	const { agent, model, effort, mode } = { ...before, ...changes };
	const switching =
		agent !== before.agent ||
		(changes.providerInstanceId !== undefined && changes.providerInstanceId !== before.providerInstanceId);
	if (!switching) {
		setState((current) => ({
			sessions: { ...current.sessions, [sessionId]: { ...before, model, effort, mode } },
		}));
	}

	const saved = await attempt(() =>
		callDaemon((daemon) =>
			daemon.updateSessionSettings({
				sessionId,
				...(changes.providerInstanceId ? { providerInstanceId: changes.providerInstanceId } : {}),
				expectedAgent: before.agent,
				agent,
				model,
				effort,
				mode,
			}),
		),
	);
	if (saved !== null || (!switching && state.sessions[sessionId]?.agent === before.agent)) {
		settleSession(sessionId, saved, { model: before.model, effort: before.effort, mode: before.mode });
	}
	if (saved === null) return false;
	if (changes.model !== undefined) updateSettings({ lastAgent: saved.agent, lastModel: saved.model });
	return true;
};

// Closing a tab only hides the chat. A running agent keeps working in the background, its chat stays in the
// sidebar, and it notifies when it finishes or needs approval. The composer's stop button is what interrupts it.
export const closeTab = (sessionId: string) => {
	const session = state.sessions[sessionId];
	if (session === undefined) return;
	const remaining = workspaceTabs(state.sessions, state.closedTabs, session.workspaceId).filter(
		(tab) => tab.id !== sessionId,
	);
	if (!state.shelf.archive.includes(sessionId))
		changeShelf({ closed: [sessionId, ...state.shelf.closed.filter((id) => id !== sessionId)] });
	setState((current) => ({ closedTabs: new Set([...current.closedTabs, sessionId]) }));
	if (state.selectedSessionId !== sessionId) return;
	const next = remaining.at(-1);
	if (next === undefined) {
		setState(() => ({ selectedSessionId: null }));
		closeChat();
	} else {
		selectSession(next.id);
	}
};

const noFailedSends: ReadonlyArray<FailedSend> = [];

export const failedSendsOf = (current: AppState, sessionId: string) => current.failedSends[sessionId] ?? noFailedSends;

let nextFailedSend = 0;

const setFailedSends = (sessionId: string, update: (sends: ReadonlyArray<FailedSend>) => ReadonlyArray<FailedSend>) =>
	setState((current) => {
		const sends = update(failedSendsOf(current, sessionId));
		return {
			failedSends:
				sends.length === 0 ? without(current.failedSends, sessionId) : { ...current.failedSends, [sessionId]: sends },
		};
	});

const releaseImages = (images: ReadonlyArray<DraftImage>) => {
	for (const image of images) URL.revokeObjectURL(image.previewUrl);
};

const noQueued: ReadonlyArray<QueuedMessage> = [];

export const queuedOf = (current: AppState, sessionId: string) => current.queued[sessionId] ?? noQueued;

let nextQueued = 0;

const setQueued = (sessionId: string, update: (queued: ReadonlyArray<QueuedMessage>) => ReadonlyArray<QueuedMessage>) =>
	setState((current) => {
		const queued = update(queuedOf(current, sessionId));
		return {
			queued: queued.length === 0 ? without(current.queued, sessionId) : { ...current.queued, [sessionId]: queued },
		};
	});

const clearQueued = (sessionId: string) => {
	if (queuedOf(state, sessionId).length > 0) setQueued(sessionId, () => []);
};

const isWorking = (session: AgentSession) => session.status === "running" || session.status === "awaitingApproval";

// After acknowledgement match the daemon ID. Text only covers events arriving before the RPC reply.
const takeStarted = (sessionId: string, events: ReadonlyArray<SessionEvent>) => {
	for (const { sequence, event } of events) {
		if (event.type !== "user.message" || sequence === null) continue;
		const started = queuedOf(state, sessionId).find((queued) =>
			queued.messageId
				? queued.messageId === event.itemId
				: queued.afterSequence < sequence && queued.text === event.text,
		);
		if (started !== undefined) setQueued(sessionId, (queued) => queued.filter((item) => item !== started));
	}
};

// A refused message is kept with the daemon's reason, for the composer to offer Retry and Discard.
// Resolves to whether the daemon took the message.
export const sendMessage = (
	sessionId: string,
	text: string,
	images: ReadonlyArray<DraftImage>,
	steer: boolean,
): Promise<boolean> => {
	const payload = images.map(({ mediaType, base64 }) => ({ mediaType, base64 }));
	const session = state.sessions[sessionId];
	// Shown before the daemon answers, so a turn that starts at once removes it again rather than racing it.
	const queued =
		session !== undefined && isWorking(session)
			? {
					id: nextQueued++,
					text,
					imageCount: images.length,
					afterSequence: state.chat?.sessionId === sessionId ? state.chat.lastSequence : -1,
				}
			: null;
	if (queued !== null) setQueued(sessionId, (current) => [...current, queued]);
	return callDaemon((daemon) => daemon.sendMessage({ sessionId, text, images: payload, steer })).then(
		(messageId) => {
			if (queued && messageId)
				setQueued(sessionId, (items) => items.map((item) => (item === queued ? { ...item, messageId } : item)));
			releaseImages(images);
			return true;
		},
		(error: unknown) => {
			if (queued !== null) setQueued(sessionId, (current) => current.filter((item) => item !== queued));
			const failed = { id: nextFailedSend++, text, images, error: errorMessage(error) };
			setFailedSends(sessionId, (sends) => [...sends, failed]);
			return false;
		},
	);
};

export const changeQueuedMessage = async (sessionId: string, item: QueuedMessage, change: QueueChange) => {
	const messageId = item.messageId;
	if (!messageId) return false;
	const result = await attempt(() => callDaemon((d) => d.changeQueuedMessage({ sessionId, messageId, change })));
	if (!result) return false;
	if (result === "unavailable") {
		toast("Steering is unavailable. Your message is still queued.", "info");
		return false;
	}
	if (result === "uncertain") toast("Delivery uncertain. Check the conversation before resending.");
	setQueued(sessionId, (items) =>
		items.flatMap((row) =>
			row.messageId !== messageId
				? [row]
				: result === "edited" && change.kind === "edit"
					? [{ ...row, text: change.text }]
					: [],
		),
	);
	return true;
};

export const retryFailedSend = (sessionId: string, id: number, steer: boolean) => {
	const failed = failedSendsOf(state, sessionId).find((send) => send.id === id);
	if (failed === undefined) return Promise.resolve(false);
	setFailedSends(sessionId, (sends) => sends.filter((send) => send.id !== id));
	return sendMessage(sessionId, failed.text, failed.images, steer);
};

export const discardFailedSend = (sessionId: string, id: number) => {
	const failed = failedSendsOf(state, sessionId).find((send) => send.id === id);
	if (failed === undefined) return;
	releaseImages(failed.images);
	setFailedSends(sessionId, (sends) => sends.filter((send) => send.id !== id));
};

export const previewRevert = (sessionId: string, messageId: string) =>
	attempt(() => callDaemon((daemon) => daemon.previewRevert({ sessionId, messageId })));

export const revertToMessage = async (sessionId: string, messageId: string) => {
	const undone = await attempt(() => callDaemon((daemon) => daemon.revertToMessage({ sessionId, messageId })));
	if (undone === null) return false;
	toast(undone.length === 1 ? "Reverted 1 file." : `Reverted ${undone.length} files.`, "info");
	const workspaceId = state.sessions[sessionId]?.workspaceId;
	if (workspaceId !== undefined) {
		setState((current) => ({
			reverts: { ...current.reverts, [workspaceId]: (current.reverts[workspaceId] ?? 0) + 1 },
		}));
	}
	return true;
};

export const respondToPlan = (sessionId: string, requestId: string, answer: PlanAnswer) =>
	attempt(() => callDaemon((daemon) => daemon.respondToPlan({ sessionId, requestId, answer })));

export const answerQuestion = (sessionId: string, requestId: string, answers: QuestionAnswers) =>
	attempt(() => callDaemon((daemon) => daemon.answerQuestion({ sessionId, requestId, answers })));

// A stop hands the queued messages back, so they are no longer waiting.
export const interruptSession = async (sessionId: string) => {
	const dropped = await attempt(() => callDaemon((daemon) => daemon.interruptSession({ sessionId })));
	if (dropped !== null) clearQueued(sessionId);
	return dropped;
};

export const respondToApproval = (sessionId: string, requestId: string, decision: ApprovalDecision) =>
	attempt(() => callDaemon((daemon) => daemon.respondToApproval({ sessionId, requestId, decision })));

// The visible chat

let stopChat: (() => void) | null = null;
let pending: Array<SessionEvent> = [];
let flushScheduled = false;
// Bumped each time a chat stream starts or stops. Interrupting a stream is asynchronous, so a stopped stream can
// still deliver events or end with an error. Checking its generation drops those instead of mixing them into the
// next chat or resubscribing a chat that was closed.
let chatGeneration = 0;

// Deltas can arrive hundreds of times a second. Applying them once per frame keeps typing and scrolling smooth.
const flush = () => {
	flushScheduled = false;
	const events = pending;
	pending = [];
	setState((current) =>
		current.chat === null || events.length === 0 ? {} : { chat: applyEvents(current.chat, events) },
	);
	if (state.chat !== null) takeStarted(state.chat.sessionId, events);
};

// failures counts the drops in a row, so a daemon that stays away is retried less and less often.
const follow = (sessionId: string, afterSequence: number, failures = 0) => {
	stopChat?.();
	const generation = ++chatGeneration;
	const isCurrent = () => generation === chatGeneration;
	let failed = failures;
	const stop = followDaemon((daemon) => daemon.subscribeSession({ sessionId, afterSequence }), {
		onItem: (event) => {
			if (!isCurrent()) return;
			failed = 0;
			pending.push(event);
			if (!flushScheduled) {
				flushScheduled = true;
				requestAnimationFrame(flush);
			}
		},
		onEnd: (error) => {
			if (!isCurrent()) return;
			flush();
			const resume = (failures: number) => {
				if (isCurrent() && state.chat?.sessionId === sessionId) follow(sessionId, state.chat.lastSequence, failures);
			};
			// Too far behind, or the socket dropped: pick up after the last event we hold, without clearing the chat.
			if (errorTag(error) === "ResubscribeRequiredError") resume(0);
			else if (error !== null && errorTag(error) !== "SessionNotFoundError") {
				setTimeout(() => resume(failed + 1), reconnectDelay(failed));
			}
		},
	});
	stopChat = () => {
		if (isCurrent()) chatGeneration++;
		stop();
	};
};

// A long chat opens on its latest events. Older pages load as the user scrolls up.
const HISTORY_PAGE = 200;
const INITIAL_HISTORY_PAGE = 96;

const loadHistory = (sessionId: string, beforeSequence: number | null) => {
	// Preserve the larger replay window for approvals and queued-message reconciliation.
	const compact =
		beforeSequence === null && state.sessions[sessionId]?.status === "idle" && queuedOf(state, sessionId).length === 0;
	const limit = compact ? INITIAL_HISTORY_PAGE : HISTORY_PAGE;
	return callDaemon((daemon) => daemon.loadSessionHistory({ sessionId, beforeSequence, limit }));
};

const openChat = async (sessionId: string) => {
	const ready = beginTiming("Thread history");
	closeChat();
	setState(() => ({ chat: emptyChat(sessionId) }));
	const generation = chatGeneration;
	const page = await loadHistory(sessionId, null).catch((error: unknown) => {
		toast(errorMessage(error));
		return null;
	});
	if (generation !== chatGeneration) return;
	if (page === null) {
		// Without the latest page the chat still loads, from its first event.
		follow(sessionId, -1);
		return;
	}
	setState((current) => (current.chat === null ? {} : { chat: applyEvents(current.chat, page) }));
	ready();
	takeStarted(sessionId, page);
	// The subscription reads stored events after the page's last one, so events stored meanwhile are neither
	// lost nor shown twice.
	follow(sessionId, state.chat?.lastSequence ?? -1);
};

// Per chat, so a page still loading for the chat just left does not hold up the one now open.
const loadingOlder = new Set<string>();

export const loadOlderEvents = async () => {
	const chat = state.chat;
	if (chat === null || chat.firstSequence === null || chat.firstSequence <= 0) return;
	const { sessionId, firstSequence } = chat;
	if (loadingOlder.has(sessionId)) return;
	loadingOlder.add(sessionId);
	const page = await attempt(() => loadHistory(sessionId, firstSequence));
	loadingOlder.delete(sessionId);
	if (page === null) return;
	// Only onto the chat it was loaded for. A chat reopened in the meantime starts from another page.
	// An empty page means nothing older is stored, so the chat stops asking.
	setState((current) =>
		current.chat?.sessionId === sessionId && current.chat.firstSequence === firstSequence
			? { chat: page.length === 0 ? { ...current.chat, firstSequence: 0 } : prependEvents(current.chat, page) }
			: {},
	);
};

const closeChat = () => {
	stopChat?.();
	stopChat = null;
	// A history load still under way belongs to the chat being closed.
	chatGeneration++;
	pending = [];
	if (state.chat !== null) setState(() => ({ chat: null }));
};

// Layout and dialogs

export const openDialog = (dialog: DialogState | null) => setState(() => ({ dialog }));

export const setPanel = (panel: Partial<AppState["panel"]>) =>
	setState((current) => ({ panel: { ...current.panel, ...panel } }));

export const openWorkspaceFile = (workspaceId: string, path: string) =>
	setState(() => ({ fileRequest: { workspaceId, path }, panel: { open: true, tab: "files" } }));

export const takeFileRequest = () => setState(() => ({ fileRequest: null }));

export const updateSettings = (changes: Partial<Settings>) => {
	setState((current) => ({ settings: { ...current.settings, ...changes } }));
	saveSettings(state.settings);
	applyFontSize(state.settings);
};

// Accounts

export const setAgentApiKey = async (agent: AgentKind, apiKey: string) => {
	const saved = await attempt(() =>
		callDaemon((daemon) => daemon.setAgentApiKey({ agent, apiKey: Redacted.make(apiKey) })),
	);
	await refreshAgents();
	return saved !== null;
};

export const removeAgentApiKey = async (agent: AgentKind) => {
	await attempt(() => callDaemon((daemon) => daemon.removeAgentApiKey({ agent })));
	await refreshAgents();
};

export const setAgentAuthMode = async (agent: AgentKind, mode: AgentAuthMode) => {
	await attempt(() => callDaemon((daemon) => daemon.setAgentAuthMode({ agent, mode })));
	await refreshAgents();
};

export const startAgentLogin = (agent: AgentKind, providerInstanceId?: string, method?: AgentLoginMethod) =>
	attempt(() =>
		callDaemon((daemon) =>
			daemon.startAgentLogin({
				agent,
				...(providerInstanceId ? { providerInstanceId } : {}),
				...(method ? { method } : {}),
			}),
		),
	);

// Returns how many working chats hold the account when it is in use and stopRunning is not set.
export const signOutAgent = async (agent: AgentKind, providerInstanceId?: string, stopRunning = false) =>
	attempt(() =>
		callDaemon((daemon) =>
			daemon.signOutAgent({ agent, ...(providerInstanceId ? { providerInstanceId } : {}), stopRunning }),
		).then(
			() => 0,
			(error: unknown) => {
				if (Schema.is(AccountInUseError)(error)) return error.running;
				throw error;
			},
		),
	);

export const submitAgentLoginCode = async (agent: AgentKind, code: string, providerInstanceId?: string) =>
	(await attempt(() =>
		callDaemon((daemon) =>
			daemon.submitAgentLoginCode({
				agent,
				...(providerInstanceId ? { providerInstanceId } : {}),
				code: Redacted.make(code),
			}),
		),
	)) !== null;
