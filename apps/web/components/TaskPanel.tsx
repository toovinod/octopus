"use client";

import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@repo/ui/components/dialog";
import { AgentMap } from "./AgentMap.tsx";
import { Maximize2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
	waitingFor,
	type Task,
	type TaskInput,
	type TaskEvent,
	type TaskDiagnostics,
	type TaskIntegration,
} from "@repo/contracts/TaskRpcs";
import { callDaemon, errorMessage } from "../lib/daemonRuntime.ts";
import { providers, taskProvider } from "../lib/providers.ts";
import { AgentKind, type AgentSession } from "@repo/contracts/AgentSession";
import { LimitPauseBar, LimitWait, ResetNote } from "./LimitPauseBar.tsx";
import { useNow } from "../lib/useNow.ts";
import { shownPause } from "../lib/limitPause.ts";
import { openTaskSession, toast, useAppState } from "../lib/store.ts";
import { useTeam } from "./TeamActivity.tsx";
import { taskGraph } from "../lib/taskGraph.ts";

const field = "mt-1 block w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-foreground";
const button = "rounded-md border px-2.5 py-1.5 font-medium hover:bg-muted disabled:opacity-50";
const primary = `${button} bg-primary text-primary-foreground hover:bg-primary/90`;
const shortName = (task: Task | undefined) => task?.prompt.trim().slice(0, 64);
function WaitingLine({ task, tasks }: { readonly task: Task; readonly tasks: readonly Task[] }) {
	const waiting = waitingFor(task, tasks);
	if (!waiting) return null;
	if (waiting.kind === "limit")
		return (
			<p className="mt-1 text-muted-foreground">
				<LimitWait agent={task.agent} resetsAt={waiting.resetsAt} />
			</p>
		);
	const [first, ...others] = waiting.tasks;
	return (
		<p className="mt-1 truncate text-muted-foreground">
			{waiting.kind === "workspace"
				? `Waiting for this workspace. ${shortName(first)} is using it.`
				: `Waiting for ${shortName(first)}${others.length ? ` and ${others.length} more` : ""}`}
		</p>
	);
}
// A long build or test is normal, so a running command is named instead of the silence.
function QuietLine({ quiet }: { readonly quiet: NonNullable<AgentSession["quiet"]> }) {
	const minutes = Math.floor((useNow() - Date.parse(quiet.since)) / 60_000);
	return quiet.command ? (
		<p className="text-muted-foreground">Running a command for {minutes} min</p>
	) : (
		<p className="text-attention">No activity for {minutes} min</p>
	);
}
const label = (task: Task) => `${task.prompt.trim().slice(0, 64)} · ${task.id.slice(-6)}`;
const isActive = (task: Task) =>
	["queued", "starting", "running", "awaitingApproval", "paused", "blocked"].includes(task.status);
const canIntegrate = (task: Task) =>
	task.status === "completed" && task.isolated && !!task.executionWorkspaceId && !task.checkpoint && !task.snapshot;
const status = (task: Task) => (task.status === "awaitingApproval" ? "Needs approval" : task.status);
type Action =
	| "redirect"
	| "resolve"
	| "archive"
	| "cancel"
	| "retry"
	| "message"
	| "integrate"
	| "review"
	| "conflicts"
	| "handoff"
	| "delegate";

export function TaskPanel({ workspaceId, visible }: { workspaceId: string; visible: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const { feed, failure, connected, refresh, origin } = useTeam();
	const tasks = feed?.tasks ?? [];
	const loaded = feed !== null;
	const [selected, setSelected] = useState("");
	const [creating, setCreating] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [feedback, setFeedback] = useState("");
	useEffect(() => {
		if (!visible) setExpanded(false);
	}, [visible]);
	useEffect(() => {
		if (origin?.taskId) setSelected(origin.taskId);
	}, [origin?.taskId]);
	const graph = taskGraph(tasks);
	const approvals = tasks.filter((t) => t.status === "awaitingApproval");
	const current = tasks.find((t) => t.id === selected);
	// The chat owns the pause and the silence, and the store follows it.
	const currentSession = useAppState((s) => s.sessions[current?.sessionId ?? ""]);
	const [integration, setIntegration] = useState<{ id: string; value: TaskIntegration } | null>(null);
	const integrable = visible && connected && current && canIntegrate(current) ? current.id : null;
	const finishedReviews = tasks.filter((t) => t.role === "review" && t.status === "completed").length;
	// biome-ignore lint/correctness/useExhaustiveDependencies: a finished review changes what the daemon answers.
	useEffect(() => {
		if (!integrable) return;
		let live = true;
		callDaemon((d) => d.taskIntegration({ id: integrable })).then(
			(value) => live && setIntegration({ id: integrable, value }),
			() => live && setIntegration(null),
		);
		return () => {
			live = false;
		};
	}, [integrable, finishedReviews]);
	const review = integration && integration.id === integrable ? integration.value.review : null;
	const activeParents = new Set<string>();
	for (const { task } of [...graph].reverse()) {
		if (task.parentId && (isActive(task) || activeParents.has(task.id))) activeParents.add(task.parentId);
	}
	function choose(id: string) {
		setCreating(false);
		setSelected(id);
		setFeedback("");
		setError("");
	}
	async function run(work: () => Promise<string> | Promise<void>) {
		if (busy) return false;
		setBusy(true);
		setError("");
		setFeedback("");
		try {
			setFeedback((await work()) || "");

			return true;
		} catch (e) {
			setError(errorMessage(e));
			return false;
		} finally {
			setBusy(false);
		}
	}
	function link(id: string) {
		const target = tasks.find((t) => t.id === id);
		return (
			<button
				type="button"
				key={id}
				disabled={!target}
				className="max-w-full truncate text-left underline underline-offset-2"
				onClick={() => choose(id)}
			>
				{target ? `${label(target)} (${status(target)})` : id}
			</button>
		);
	}
	const content = (
		<section aria-label="Task supervision" className="h-full overflow-auto p-3 text-xs">
			<fieldset disabled={busy} className="min-w-0 space-y-3">
				<div className="flex items-center justify-between">
					<h2 className="text-sm font-semibold">Tasks {loaded && `· ${tasks.length}`}</h2>
					{!expanded && (
						<button
							type="button"
							className="ml-auto mr-2 flex items-center gap-1 rounded-md px-2 py-1.5 hover:bg-muted"
							onClick={() => setExpanded(true)}
						>
							<Maximize2 size={14} />
							Expand
						</button>
					)}
					<button
						type="button"
						className={button}
						onClick={() => {
							choose("");
							setCreating(!creating);
						}}
					>
						{creating ? "Close form" : "+ New task"}
					</button>
				</div>
				{failure && (
					<p role="alert" className="text-destructive">
						{failure}{" "}
						<button type="button" className={button} onClick={() => refresh()}>
							Reconnect
						</button>
					</p>
				)}
				{!loaded && !failure && <p role="status">Loading tasks…</p>}
				{loaded && (
					<div className="space-y-1">
						<p className="text-muted-foreground">
							{tasks.filter((t) => t.status === "running").length} running ·{" "}
							{tasks.filter((t) => t.status === "completed").length} completed ·{" "}
							{tasks.filter((t) => t.status === "failed").length} failed · {approvals.length} awaiting approval
						</p>
						{approvals.map((t) => (
							<button
								key={t.id}
								type="button"
								className={`${primary} block w-full truncate text-left`}
								onClick={() => choose(t.id)}
							>
								Review · {label(t)}
							</button>
						))}
					</div>
				)}
				<fieldset disabled={!connected} className="min-w-0 space-y-3">
					{creating && origin && origin.workspaceId !== workspaceId && (
						<p className="text-attention">New tasks start in the team’s original workspace.</p>
					)}
					{creating && (
						<CreateTask
							workspaceId={origin?.workspaceId ?? workspaceId}
							tasks={tasks}
							create={(input) =>
								run(async () => {
									const row = await callDaemon((d) => d.createTask({ ...input, requestId: crypto.randomUUID() }));
									choose(row.id);
									return "Task created.";
								})
							}
						/>
					)}
					{loaded && !tasks.length && !creating && (
						<p className="rounded-lg border border-dashed p-4 text-muted-foreground">
							Create a task to track an agent here. Add dependencies to run work in sequence.
						</p>
					)}
					<div className={expanded ? "grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,32%)]" : "space-y-3"}>
						{tasks.length > 0 && expanded && (
							<AgentMap tasks={tasks} events={feed?.events ?? []} selected={selected} choose={choose} />
						)}
						{expanded && !current && tasks.length > 0 && (
							<p className="rounded-xl border border-dashed p-5 text-muted-foreground">
								Select an agent to inspect its work, send instructions or review changes.
							</p>
						)}
						{tasks.length > 0 && !expanded && (
							<ol aria-label="Task graph" className="max-h-64 divide-y overflow-auto rounded-lg border">
								{graph.map(({ task, depth }) => (
									<li
										style={{ paddingLeft: 8 + Math.min(depth, 5) * 12 }}
										key={task.id}
										className={selected === task.id ? "bg-muted p-2" : "p-2"}
									>
										<button
											type="button"
											className="flex w-full items-center gap-2 text-left hover:underline"
											aria-pressed={selected === task.id}
											onClick={() => choose(task.id)}
										>
											<span className="min-w-0 flex-1 truncate font-medium">
												{depth > 0 && "↳ "}
												{label(task)}
											</span>
											<span
												className={
													task.status === "awaitingApproval"
														? "rounded bg-primary px-1.5 py-1 text-primary-foreground"
														: task.status === "failed"
															? "text-destructive"
															: task.status === "paused"
																? "text-attention"
																: "text-muted-foreground"
												}
											>
												{status(task)}
											</span>
										</button>
										<div className="mt-1 text-muted-foreground">
											{task.team ? "Lead" : (task.role ?? "Task")} · {task.agent} · {task.model} ·{" "}
											{task.isolated ? "Isolated" : "Shared"}
											{task.status === "paused" && <ResetNote sessionId={task.sessionId} />}
										</div>
										<WaitingLine task={task} tasks={tasks} />
										{task.parentId && <div className="mt-1 flex gap-1">Parent {link(task.parentId)}</div>}
										{task.dependsOn.map((id) => (
											<div key={id} className="mt-1 flex gap-1">
												<span className="shrink-0">Depends on</span>
												{link(id)}
											</div>
										))}
									</li>
								))}
							</ol>
						)}
						{current && (
							<article
								key={current.id}
								className={
									expanded
										? "max-h-[70vh] space-y-3 overflow-auto rounded-xl border p-4 [overflow-wrap:anywhere]"
										: "space-y-3 [overflow-wrap:anywhere]"
								}
							>
								<h3 className="font-semibold">
									Attempt {current.attempt} · {status(current)}
									{review?.state === "stale" && <span className="text-attention"> · Review outdated</span>}
									{review?.state === "current" && (
										<>
											{" "}
											· Reviewed <code>{review.commit.slice(0, 7)}</code>
										</>
									)}
								</h3>
								<p className="whitespace-pre-wrap">{current.prompt}</p>
								{current.status === "paused" && (
									<LimitPauseBar key={current.id} session={currentSession} note=" Files and chat are kept." />
								)}
								{current.status === "running" && currentSession?.quiet && <QuietLine quiet={currentSession.quiet} />}
								{(current.sessionId || current.executionWorkspaceId) && (
									<button
										type="button"
										className={current.status === "awaitingApproval" ? primary : button}
										onClick={() =>
											void run(async () => {
												await openTaskSession(
													current.workspaceId,
													current.executionWorkspaceId ?? current.workspaceId,
													current.sessionId,
												);
												setExpanded(false);
											})
										}
									>
										{current.status === "awaitingApproval"
											? "Review approval in chat"
											: current.sessionId
												? "Open task chat"
												: "Open workspace"}
									</button>
								)}
								{current.result && !(current.status === "paused" && shownPause(currentSession)) && (
									<details open>
										<summary className="cursor-pointer font-medium">Result</summary>
										<pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2">
											{current.result}
										</pre>
									</details>
								)}
								<div className="grid gap-1">
									{current.team && (
										<p>
											Worker model · {current.team.agent} / {current.team.model}
										</p>
									)}
									{current.sourceTaskId && <div>Source {link(current.sourceTaskId)}</div>}
									<h4 className="font-medium">Children · {tasks.filter((t) => t.parentId === current.id).length}</h4>
									{tasks.filter((t) => t.parentId === current.id).map((t) => link(t.id))}
									<p className="text-muted-foreground">
										{current.team &&
											"The lead receives child results automatically and keeps running until the work is complete."}
									</p>
								</div>
								{current.messages.length > 0 && (
									<details>
										<summary className="cursor-pointer">Mailbox · {current.messages.length}</summary>
										{current.messages.map((message, index) => (
											<p className="mt-2 whitespace-pre-wrap border-l pl-2" key={String(index) + message}>
												{message}
											</p>
										))}
									</details>
								)}
								<RunHistory id={current.id} />
								<Timeline
									events={(feed?.events ?? []).filter((event) => event.taskId === current.id)}
									attempt={current.attempt}
								/>
								<Controls
									hasActiveChildren={activeParents.has(current.id)}
									task={current}
									checkIntegration={async () => {
										let value: TaskIntegration | null = null;
										await run(async () => {
											value = await callDaemon((d) => d.taskIntegration({ id: current.id }));
											setIntegration({ id: current.id, value });
										});
										return value;
									}}
									control={(action, text = "") =>
										run(
											async () =>
												(await callDaemon((d) =>
													d.controlTask({ requestId: crypto.randomUUID(), id: current.id, action, text }),
												)) || "Action completed.",
										)
									}
								/>
							</article>
						)}
					</div>
				</fieldset>
				{busy && <p role="status">Working…</p>}
				{error && (
					<p role="alert" className="whitespace-pre-wrap text-destructive">
						{error}
					</p>
				)}
				{feedback && (
					<pre role="status" className="whitespace-pre-wrap rounded-md bg-muted p-2 [overflow-wrap:anywhere]">
						{feedback}
					</pre>
				)}
			</fieldset>
		</section>
	);
	if (!expanded) return content;
	return (
		<Dialog open onOpenChange={setExpanded}>
			<DialogContent className="flex h-[96vh] flex-col gap-1 overflow-hidden p-4 sm:max-w-[97vw]">
				<DialogTitle className="px-3 pt-1">Orchestration</DialogTitle>
				<DialogDescription className="sr-only">
					Explore live dependencies, execution history and task controls.
				</DialogDescription>
				{content}
			</DialogContent>
		</Dialog>
	);
}

function Provider({ task, prefix = "" }: { task?: Task; prefix?: string }) {
	const agents = useAppState((s) => s.agents);
	const [agent, setAgent] = useState(task?.agent ?? agents[0]?.kind ?? "codex");
	const info = agents.find((a) => a.kind === agent);
	return (
		<div className="grid grid-cols-[auto_1fr] gap-2">
			<label>
				Provider
				<select
					className={field}
					name={`${prefix}agent`}
					value={agent}
					onChange={(e) => setAgent(taskProvider(e.target.value) ?? agent)}
				>
					{AgentKind.literals.map((kind) => (
						<option key={kind} value={kind}>
							{providers[kind].name}
						</option>
					))}
				</select>
			</label>
			<label className="min-w-0">
				Model
				<input
					key={agent + (info?.defaultModel ?? "")}
					className={field}
					name={`${prefix}model`}
					required
					list={`${prefix}task-models`}
					defaultValue={task?.agent === agent ? task.model : info?.defaultModel}
				/>
			</label>
			<datalist id={`${prefix}task-models`}>
				{info?.models.map((m) => (
					<option key={m.id} value={m.id}>
						{m.label}
					</option>
				))}
			</datalist>
		</div>
	);
}

function Role() {
	return (
		<label className="block">
			Role
			<select name="role" className={field}>
				<option value="implementation">Implementation</option>
				<option value="review">Review</option>
				<option value="research">Research</option>
			</select>
		</label>
	);
}

function selectedRole(data: FormData): NonNullable<TaskInput["role"]> {
	const role = data.get("role");
	return role === "review" || role === "research" ? role : "implementation";
}

function CreateTask({
	workspaceId,
	tasks,
	create,
}: {
	workspaceId: string;
	tasks: readonly Task[];
	create: (input: TaskInput) => Promise<boolean>;
}) {
	const chat = useAppState((s) =>
		s.selectedWorkspaceId === workspaceId && s.chat?.sessionId === s.selectedSessionId ? s.chat : null,
	);

	const [team, setTeam] = useState(false);

	const [checkpoint, setCheckpoint] = useState("");
	const messages =
		chat?.items.filter((item) => item.kind === "user").filter((item) => !item.messageId.startsWith("copy:")) ?? [];
	const branch = messages.find((item) => JSON.stringify([chat?.sessionId, item.messageId]) === checkpoint);
	return (
		<form
			className="space-y-3 rounded-lg border p-3"
			onSubmit={(e) => {
				e.preventDefault();
				const data = new FormData(e.currentTarget);
				const agent = taskProvider(data.get("agent"));
				const worker = team ? taskProvider(data.get("workeragent")) : agent;
				if (!agent || !worker) return toast("Choose a supported provider.");
				void create({
					...(!team ? { role: selectedRole(data) } : {}),
					workspaceId,
					agent,
					model: String(data.get("model")).trim(),
					prompt: String(data.get("prompt")).trim(),
					parentId: String(data.get("parent") || "") || null,
					dependsOn: data.getAll("dependency").map(String),
					...(team
						? {
								team: {
									agent: worker,
									model: String(data.get("workermodel")).trim(),
								},
							}
						: {}),
					isolated: !!branch || data.has("isolated"),
					checkpoint: branch && chat ? { sessionId: chat.sessionId, messageId: branch.messageId } : null,
				});
			}}
		>
			<label className="block">
				Instructions
				<textarea required className={field} rows={3} name="prompt" />
			</label>
			<Provider />
			{!team && <Role />}
			<label className="flex gap-2">
				<input type="checkbox" checked={team} disabled={!!checkpoint} onChange={(e) => setTeam(e.target.checked)} />
				Set worker defaults
			</label>
			{team && (
				<div className="space-y-2 rounded border p-2">
					<p>
						Workers use your selected provider and model unless otherwise requested. Review changes before integrating.
					</p>
					<Provider prefix="worker" />
				</div>
			)}
			<label className="block">
				Parent
				<select name="parent" className={field}>
					<option value="">No parent</option>
					{tasks.map((t) => (
						<option key={t.id} value={t.id}>
							{label(t)}
						</option>
					))}
				</select>
			</label>
			{tasks.length > 0 && (
				<fieldset>
					<legend>Wait for completion</legend>
					<div className="max-h-28 overflow-auto">
						{tasks.map((t) => (
							<label key={t.id} className="mt-1 flex gap-2">
								<input type="checkbox" name="dependency" value={t.id} />
								<span className="truncate">{label(t)}</span>
							</label>
						))}
					</div>
				</fieldset>
			)}
			<label className="block">
				{team ? "Teams start from committed HEAD" : "Branch from active chat"}
				<select
					disabled={team}
					className={field}
					value={branch ? checkpoint : ""}
					onChange={(e) => setCheckpoint(e.target.value)}
				>
					<option value="">No checkpoint</option>
					{messages.map((m, i) => (
						<option key={m.messageId} value={JSON.stringify([chat?.sessionId, m.messageId])}>
							{i + 1}. {m.text.slice(0, 72) || "Attachment"}
						</option>
					))}
				</select>
			</label>
			{branch ? (
				<p>Checkpoint branches use an isolated workspace. Clear the checkpoint to start a team.</p>
			) : (
				<label className="flex gap-2">
					<input type="checkbox" name="isolated" defaultChecked />
					Use isolated workspace
				</label>
			)}
			<button type="submit" disabled={!!checkpoint && !branch} className={primary}>
				Create task
			</button>
			{checkpoint && !branch && (
				<button type="button" onClick={() => setCheckpoint("")}>
					Clear unavailable checkpoint
				</button>
			)}
		</form>
	);
}

const handoffFields = [
	["objective", "Original objective"],
	["progress", "Current status and dependencies"],
	["files", "Changed file paths and branch"],
	["findings", "Prior replies and worker findings"],
	["outstanding", "Unfinished child assignments"],
] as const;
function Controls({
	task,
	control,
	checkIntegration,
	hasActiveChildren,
}: {
	checkIntegration: () => Promise<TaskIntegration | null>;
	hasActiveChildren: boolean;
	task: Task;
	control: (action: Action, text?: string) => Promise<boolean>;
}) {
	const [mode, setMode] = useState<Action | null>(null);
	const [draft, setDraft] = useState("");
	const [checked, setChecked] = useState<TaskIntegration | null>(null);
	// The commits the last "Check conflicts" looked at. Integration is refused if either branch moved since.
	const [planned, setPlanned] = useState<TaskIntegration | null>(null);
	// At the same commit the review is outdated only by uncommitted changes, which integration refuses by itself.
	const stale =
		mode === "integrate" && checked?.review?.state === "stale" && checked.review.commit !== checked.source
			? checked.review
			: null;
	const active = isActive(task);
	// A running agent can take the message during its turn, or after it. Fixed when the form opens, so the buttons keep
	// their meaning if the task ends while the user types.
	const [openedRunning, setOpenedRunning] = useState(false);
	const choosesWhen = mode === "message" && openedRunning;
	async function openIntegrate() {
		if (mode === "integrate") return setMode(null);
		const value = await checkIntegration();
		if (!value) return;
		setChecked(value);
		setMode("integrate");
	}
	async function checkConflicts() {
		const value = canIntegrate(task) ? await checkIntegration() : null;
		if (canIntegrate(task) && !value) return;
		setPlanned(value);
		await control("conflicts");
	}
	function toggle(action: Action) {
		setMode(mode === action ? null : action);
		setOpenedRunning(task.status === "running");
		setDraft("");
	}
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-1.5">
				{(active || hasActiveChildren) && (
					<button type="button" className={button} onClick={() => toggle("cancel")}>
						{hasActiveChildren || task.team ? "Cancel team…" : "Cancel task…"}
					</button>
				)}
				{!active && task.status !== "completed" && (
					<button type="button" className={button} onClick={() => void control("retry")}>
						Retry
					</button>
				)}
				{(task.status === "paused"
					? (["message", "handoff"] as const)
					: (["message", "handoff", "delegate"] as const)
				).map((action) => (
					<button
						type="button"
						className={button}
						key={action}
						disabled={action === "handoff" && active && task.status !== "paused"}
						aria-expanded={mode === action}
						onClick={() => toggle(action)}
					>
						{{ message: "Message", handoff: "Hand off", delegate: "Delegate" }[action]}
					</button>
				))}
				{!active && task.isolated && task.executionWorkspaceId && (
					<button type="button" className={button} onClick={() => toggle("archive")}>
						Archive worktree…
					</button>
				)}
				{task.status !== "paused" && task.isolated && task.executionWorkspaceId && (
					<>
						<button type="button" className={button} onClick={() => void checkConflicts()}>
							Check conflicts
						</button>
						{canIntegrate(task) && (
							<button type="button" className={button} onClick={() => toggle("resolve")}>
								Resolve conflicts…
							</button>
						)}
						{canIntegrate(task) && (
							<button type="button" className={button} onClick={() => void openIntegrate()}>
								Integrate…
							</button>
						)}
					</>
				)}
			</div>
			{mode && (
				<form
					key={mode}
					className="space-y-2 rounded-lg border p-2"
					onSubmit={async (e) => {
						e.preventDefault();
						const data = new FormData(e.currentTarget);
						if ((mode === "handoff" || mode === "delegate") && !taskProvider(data.get("agent")))
							return toast("Choose a supported provider.");
						const text =
							mode === "handoff"
								? JSON.stringify({
										agent: data.get("agent"),
										model: String(data.get("model")).trim(),
										workspace: data.get("workspace"),
										instructions: data.get("instructions"),
										include: Object.fromEntries(handoffFields.map(([key]) => [key, data.has(key)])),
									})
								: mode === "delegate"
									? JSON.stringify({
											agent: data.get("agent"),
											model: String(data.get("model")).trim(),
											prompt: draft.trim(),
											role: selectedRole(data),
											isolated: data.has("isolated"),
										})
									: mode === "integrate" && checked
										? JSON.stringify({
												expected: {
													source: (planned ?? checked).source,
													target: (planned ?? checked).target,
												},
												...(stale ? { acceptStaleReview: true } : {}),
											})
										: draft.trim();
						if (await control(choosesWhen ? "redirect" : mode, text)) setMode(null);
					}}
				>
					{mode === "resolve" ? (
						<p>
							Start an implementation agent in a copy of this branch to resolve conflicts with the target? Review its
							commit before integrating.
						</p>
					) : mode === "archive" ? (
						<p>Archive this isolated worktree? It must be clean and integrated. The branch is retained for restore.</p>
					) : mode === "cancel" ? (
						<p>Stop this task and all running or queued descendants?</p>
					) : stale && checked ? (
						<p>
							The review covers <code>{stale.commit.slice(0, 7)}</code>. This branch is now at{" "}
							<code>{checked.source.slice(0, 7)}</code>, so the newest changes have not been reviewed.
						</p>
					) : mode === "integrate" ? (
						<p>Apply this task’s changes to the source workspace? Review conflicts first.</p>
					) : mode === "handoff" ? (
						<>
							<h4 className="font-semibold">Hand off task</h4>
							<p className="truncate text-muted-foreground">
								From {task.agent} · {task.model}
							</p>
							<Provider task={task} />
							<fieldset className="space-y-2 border-y py-3">
								<legend className="font-medium">Included context</legend>
								{handoffFields.map(([key, label]) => (
									<label key={key} className="flex gap-2">
										<input type="checkbox" name={key} defaultChecked />
										{label}
									</label>
								))}
								<p className="text-muted-foreground">
									Selections control the briefing. Replies may repeat earlier prompts or file paths.
								</p>
							</fieldset>
							<fieldset className="space-y-2">
								<legend className="font-medium">Workspace</legend>
								<label className="flex gap-2">
									<input type="radio" name="workspace" value="current" defaultChecked />
									Continue here
								</label>
								<label className="flex gap-2">
									<input
										type="radio"
										name="workspace"
										value="isolated"
										disabled={
											!!task.checkpoint ||
											!!task.snapshot ||
											!!(
												task.executionWorkspaceId &&
												task.executionWorkspaceId !== task.workspaceId &&
												task.status !== "completed"
											)
										}
									/>
									New isolated worktree
								</label>
								<p className="text-muted-foreground">
									New worktrees start at committed HEAD. Uncommitted edits stay here.
								</p>
							</fieldset>
							<label className="block">
								Next steps
								<textarea
									name="instructions"
									maxLength={8000}
									className={field}
									rows={3}
									placeholder="What should the next agent do?"
								/>
							</label>
						</>
					) : (
						<>
							{mode === "delegate" && (
								<>
									<Provider task={task} />
									<Role />
									<label className="flex gap-2">
										<input type="checkbox" name="isolated" defaultChecked />
										Use isolated workspace
									</label>
								</>
							)}
							<label className="block">
								{mode === "delegate" ? "Child instructions" : "Message to agent"}
								<textarea
									className={field}
									rows={4}
									required
									value={draft}
									onChange={(e) => setDraft(e.target.value)}
								/>
							</label>
						</>
					)}
					{stale && (
						<button
							type="button"
							className={`${primary} mr-2`}
							onClick={async () => {
								if (await control("review")) setMode(null);
							}}
						>
							Review again
						</button>
					)}
					<button
						type="submit"
						className={stale ? button : primary}
						disabled={(mode === "delegate" || mode === "message") && !draft.trim()}
					>
						{
							{
								message: choosesWhen ? "Send now" : "Send message",
								redirect: "Send now",
								handoff: "Confirm handoff",
								delegate: "Create child",
								integrate: stale ? "Integrate anyway" : "Confirm integration",
								review: "Review again",
								conflicts: "Check",
								resolve: "Start resolution",
								cancel: "Confirm cancellation",
								archive: "Confirm archive",
								retry: "Retry",
							}[mode]
						}
					</button>
					{choosesWhen && (
						<button
							type="button"
							className={`${button} ml-1`}
							disabled={!draft.trim()}
							onClick={async () => {
								if (await control("message", draft.trim())) setMode(null);
							}}
						>
							Send after this turn
						</button>
					)}
					<button type="button" className="ml-2" onClick={() => setMode(null)}>
						Dismiss
					</button>
				</form>
			)}
		</div>
	);
}

function eventSpan(run: readonly TaskEvent[]) {
	const first = run.at(0),
		last = run.at(-1);
	if (!first || !last || first === last) return "";
	const seconds = Math.round((Date.parse(last.at) - Date.parse(first.at)) / 1000);
	return Number.isFinite(seconds) ? ` over ${Math.floor(seconds / 60)}m ${seconds % 60}s` : "";
}

function Timeline({ events, attempt }: { events: readonly TaskEvent[]; attempt: number }) {
	const runs = new Map<number, TaskEvent[]>();
	for (const event of [...events].sort((a, b) => a.at.localeCompare(b.at))) {
		const run = runs.get(event.attempt) ?? [];
		run.push(event);
		runs.set(event.attempt, run);
	}
	if (!runs.size) return null;
	return (
		<section className="space-y-2">
			<h4 className="font-medium">Timeline</h4>
			{[...runs]
				.sort(([a], [b]) => b - a)
				.map(([number, run]) => (
					<details key={number} open={number === attempt}>
						<summary className="cursor-pointer">
							{number === 0 ? "Before first run" : `Attempt ${number}`} · {run.length} events{eventSpan(run)}
						</summary>
						<ol className="mt-1 max-h-56 space-y-2 overflow-auto border-l pl-2">
							{run.map((event) => (
								<li key={event.id}>
									<time
										dateTime={event.at}
										title={new Date(event.at).toLocaleString()}
										className="text-muted-foreground"
									>
										{new Date(event.at).toLocaleTimeString()}
									</time>{" "}
									· <strong>{event.kind}</strong>
									<p className="whitespace-pre-wrap">{event.detail}</p>
								</li>
							))}
						</ol>
					</details>
				))}
		</section>
	);
}

function RunHistory({ id }: { id: string }) {
	const [page, setPage] = useState<TaskDiagnostics | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	async function load(before: number | null) {
		setBusy(true);
		setError("");
		try {
			setPage(await callDaemon((d) => d.taskDiagnostics({ id, before })));
		} catch (e) {
			setError(errorMessage(e));
		} finally {
			setBusy(false);
		}
	}
	return (
		<section className="space-y-2">
			<button type="button" className={button} disabled={busy} onClick={() => void load(null)}>
				{busy ? "Loading…" : page ? "Refresh run history" : "Inspect run history"}
			</button>
			{error && <p role="alert">{error}</p>}
			{page && (
				<>
					<button className={button} type="button" onClick={() => setPage(null)}>
						Hide
					</button>
					{!page.runs.length && <p>No recorded attempts.</p>}
					{page.runs.map((run) => (
						<details key={run.attempt} className="rounded-md border p-2">
							<summary className="cursor-pointer">
								Attempt {run.attempt} · {run.status} · {new Date(run.startedAt).toLocaleString()}
							</summary>
							<p className="mt-1 break-all">Session {run.sessionId ?? "not started"}</p>
							<p className="text-muted-foreground tabular-nums">
								{run.usage ? (
									<>
										Context · {run.usage.contextTokens.toLocaleString()}
										{run.usage.contextWindow !== null && <> of {run.usage.contextWindow.toLocaleString()}</>} tokens
									</>
								) : (
									"Context usage unavailable"
								)}
							</p>
							{page.dispatches
								.filter((d) => d.attempt === run.attempt)
								.map((d) => (
									<p key={d.kind + d.status}>
										{d.kind} · {d.status} × {d.count}
									</p>
								))}
							<pre className="max-h-48 overflow-auto whitespace-pre-wrap">{run.result}</pre>
						</details>
					))}
					{(page.runs.at(-1)?.attempt ?? 0) > 1 && (
						<button
							type="button"
							disabled={busy}
							className={button}
							onClick={() => void load(page.runs.at(-1)?.attempt ?? null)}
						>
							Older attempts
						</button>
					)}
				</>
			)}
		</section>
	);
}
