"use client";

import { useEffect, useState } from "react";
import type { Task, TaskInput } from "@repo/contracts/TaskRpcs";
import { callDaemon, errorMessage } from "../lib/daemonRuntime.ts";
import { openTaskSession, useAppState } from "../lib/store.ts";
import { parseDelegation } from "../lib/taskDraft.ts";

const field = "mt-1 block w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-foreground";
const button = "rounded-md border px-2.5 py-1.5 font-medium hover:bg-muted disabled:opacity-50";
const primary = `${button} bg-primary text-primary-foreground hover:bg-primary/90`;
const label = (task: Task) => `${task.prompt.trim().slice(0, 64)} · ${task.id.slice(-6)}`;
const status = (task: Task) => (task.status === "awaitingApproval" ? "Needs approval" : task.status);
type Action = "cancel" | "retry" | "message" | "integrate" | "conflicts" | "handoff" | "delegate";

export function TaskPanel({ workspaceId, visible }: { workspaceId: string; visible: boolean }) {
	const [tasks, setTasks] = useState<readonly Task[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [failure, setFailure] = useState("");
	const [revision, refresh] = useState(0);
	const [selected, setSelected] = useState("");
	const [creating, setCreating] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [feedback, setFeedback] = useState("");
	// biome-ignore lint/correctness/useExhaustiveDependencies: revision restarts polling after a mutation.
	useEffect(() => {
		if (!visible) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		async function poll() {
			try {
				const rows = await callDaemon((d) => d.listTasks({ workspaceId }));
				if (stopped) return;
				setTasks(rows);
				setLoaded(true);
				setFailure("");
			} catch (e) {
				if (!stopped) setFailure(errorMessage(e));
			}
			if (!stopped) timer = setTimeout(poll, 2000);
		}
		void poll();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [visible, workspaceId, revision]);
	const current = tasks.find((t) => t.id === selected);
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
			refresh((n) => n + 1);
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
	return (
		<section aria-label="Task supervision" className="h-full overflow-auto p-3 text-xs">
			<fieldset disabled={busy} className="min-w-0 space-y-3">
				<div className="flex items-center justify-between">
					<h2 className="text-sm font-semibold">Tasks {loaded && `· ${tasks.length}`}</h2>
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
						Refresh failed · {failure}
					</p>
				)}
				{!loaded && !failure && <p role="status">Loading tasks…</p>}
				{creating && (
					<CreateTask
						workspaceId={workspaceId}
						tasks={tasks}
						create={(input) =>
							run(async () => {
								const row = await callDaemon((d) => d.createTask(input));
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
				{tasks.length > 0 && (
					<ol aria-label="Task graph" className="max-h-64 divide-y overflow-auto rounded-lg border">
						{tasks.map((task) => (
							<li key={task.id} className={selected === task.id ? "bg-muted p-2" : "p-2"}>
								<button
									type="button"
									className="flex w-full items-center gap-2 text-left hover:underline"
									aria-pressed={selected === task.id}
									onClick={() => choose(task.id)}
								>
									<span className="min-w-0 flex-1 truncate font-medium">{label(task)}</span>
									<span
										className={
											task.status === "awaitingApproval"
												? "rounded bg-primary px-1.5 py-1 text-primary-foreground"
												: task.status === "failed"
													? "text-destructive"
													: "text-muted-foreground"
										}
									>
										{status(task)}
									</span>
								</button>
								<div className="mt-1 text-muted-foreground">
									{task.agent} · {task.model} · {task.isolated ? "Isolated" : "Shared"}
								</div>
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
					<article className="space-y-3 [overflow-wrap:anywhere]">
						<h3 className="font-semibold">
							Attempt {current.attempt} · {status(current)}
						</h3>
						<p className="whitespace-pre-wrap">{current.prompt}</p>
						{(current.sessionId || current.executionWorkspaceId) && (
							<button
								type="button"
								className={current.status === "awaitingApproval" ? primary : button}
								onClick={() =>
									void run(() =>
										openTaskSession(workspaceId, current.executionWorkspaceId ?? workspaceId, current.sessionId),
									)
								}
							>
								{current.status === "awaitingApproval"
									? "Review approval in chat"
									: current.sessionId
										? "Open task chat"
										: "Open workspace"}
							</button>
						)}
						{current.result && (
							<details open>
								<summary className="cursor-pointer font-medium">Result</summary>
								<pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2">
									{current.result}
								</pre>
							</details>
						)}
						<div className="grid gap-1">
							<h4 className="font-medium">Children</h4>
							{tasks.filter((t) => t.parentId === current.id).map((t) => link(t.id))}
							<p className="text-muted-foreground">
								Child results arrive in the parent’s mailbox. Send a message to the parent to resume it.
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
						<Controls
							key={current.id}
							task={current}
							control={(action, text = "") =>
								run(
									async () =>
										(await callDaemon((d) => d.controlTask({ id: current.id, action, text }))) || "Action completed.",
								)
							}
						/>
					</article>
				)}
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
					onChange={(e) => setAgent(e.target.value === "claude" ? "claude" : "codex")}
				>
					<option value="codex">Codex</option>
					<option value="claude">Claude</option>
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

function CreateTask({
	workspaceId,
	tasks,
	create,
}: {
	workspaceId: string;
	tasks: readonly Task[];
	create: (input: TaskInput) => Promise<boolean>;
}) {
	const chat = useAppState((s) => (s.chat?.sessionId === s.selectedSessionId ? s.chat : null));
	const [team, setTeam] = useState(false);
	const [checkpoint, setCheckpoint] = useState("");
	const messages = chat?.items.filter((item) => item.kind === "user") ?? [];
	const branch = messages.find((item) => JSON.stringify([chat?.sessionId, item.messageId]) === checkpoint);
	return (
		<form
			className="space-y-3 rounded-lg border p-3"
			onSubmit={(e) => {
				e.preventDefault();
				const data = new FormData(e.currentTarget);
				void create({
					workspaceId,
					agent: data.get("agent") === "claude" ? "claude" : "codex",
					model: String(data.get("model")).trim(),
					prompt: String(data.get("prompt")).trim(),
					parentId: String(data.get("parent") || "") || null,
					dependsOn: data.getAll("dependency").map(String),
					...(team
						? {
								team: {
									agent: data.get("workeragent") === "claude" ? "claude" : "codex",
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
			<label className="flex gap-2">
				<input type="checkbox" checked={team} onChange={(e) => setTeam(e.target.checked)} />
				Let the lead plan and delegate
			</label>
			{team && (
				<div className="space-y-2 rounded border p-2">
					<p>
						Authorize up to three isolated workers from source HEAD, then one summary by the lead. Each run uses your
						selected provider account. No automatic merge.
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
				Branch from active chat
				<select className={field} value={branch ? checkpoint : ""} onChange={(e) => setCheckpoint(e.target.value)}>
					<option value="">No checkpoint</option>
					{messages.map((m, i) => (
						<option key={m.messageId} value={JSON.stringify([chat?.sessionId, m.messageId])}>
							{i + 1}. {m.text.slice(0, 72) || "Attachment"}
						</option>
					))}
				</select>
			</label>
			{branch ? (
				<p>Checkpoint branches use an isolated workspace.</p>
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

function Controls({ task, control }: { task: Task; control: (action: Action, text?: string) => Promise<boolean> }) {
	const [mode, setMode] = useState<Action | null>(null);
	const [draft, setDraft] = useState("");
	const active = ["queued", "starting", "running", "awaitingApproval", "blocked"].includes(task.status);
	function toggle(action: Action) {
		setMode(mode === action ? null : action);
		setDraft(
			action === "delegate"
				? JSON.stringify(
						parseDelegation(task.result) ?? { agent: task.agent, model: task.model, prompt: "", isolated: true },
						null,
						2,
					)
				: "",
		);
	}
	const child = parseDelegation(draft);
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-1.5">
				{active ? (
					<button type="button" className={button} onClick={() => void control("cancel")}>
						Cancel task
					</button>
				) : (
					task.status !== "completed" && (
						<button type="button" className={button} onClick={() => void control("retry")}>
							Retry
						</button>
					)
				)}
				{(["message", "handoff", "delegate"] as const).map((action) => (
					<button
						type="button"
						className={button}
						key={action}
						disabled={action === "handoff" && active}
						aria-expanded={mode === action}
						onClick={() => toggle(action)}
					>
						{{ message: "Message", handoff: "Hand off", delegate: "Delegate" }[action]}
					</button>
				))}
				{task.isolated && task.executionWorkspaceId && (
					<>
						<button type="button" className={button} onClick={() => void control("conflicts")}>
							Check conflicts
						</button>
						{task.status === "completed" && !task.checkpoint && (
							<button type="button" className={button} onClick={() => toggle("integrate")}>
								Integrate…
							</button>
						)}
					</>
				)}
			</div>
			{mode && (
				<form
					className="space-y-2 rounded-lg border p-2"
					onSubmit={async (e) => {
						e.preventDefault();
						const data = new FormData(e.currentTarget);
						const text =
							mode === "handoff"
								? JSON.stringify({ agent: data.get("agent"), model: String(data.get("model")).trim() })
								: mode === "delegate"
									? JSON.stringify(child)
									: draft.trim();
						if (await control(mode, text)) setMode(null);
					}}
				>
					{mode === "integrate" ? (
						<p>Apply this task’s changes to the source workspace? Review conflicts first.</p>
					) : mode === "handoff" ? (
						<Provider task={task} />
					) : (
						<label className="block">
							{mode === "delegate" ? "Review child instructions and settings (JSON)" : "Message to agent"}
							<textarea
								className={`${field} font-mono`}
								rows={mode === "delegate" ? 8 : 3}
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
							/>
						</label>
					)}
					{mode === "delegate" && !child && (
						<p>Enter agent (claude or codex), model, a nonempty prompt and isolated (true or false).</p>
					)}
					<button
						type="submit"
						className={primary}
						disabled={(mode === "delegate" && !child) || (mode === "message" && !draft.trim())}
					>
						{
							{
								message: "Send message",
								handoff: "Confirm handoff",
								delegate: "Create child",
								integrate: "Confirm integration",
								conflicts: "Check",
								cancel: "Cancel",
								retry: "Retry",
							}[mode]
						}
					</button>
					<button type="button" className="ml-2" onClick={() => setMode(null)}>
						Dismiss
					</button>
				</form>
			)}
		</div>
	);
}
