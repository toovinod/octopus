import { agentNames, pauseView, resetTime, shownPause } from "../lib/limitPause.ts";
import { continueSession, setContinueAtReset, useAppState } from "../lib/store.ts";
import type { AgentSession } from "@repo/contracts/AgentSession";
import { Button } from "@repo/ui/components/button";
import { useNow } from "../lib/useNow.ts";
import { cn } from "@repo/ui/lib/utils";
import { useState } from "react";

// Says that a usage limit paused the chat, and how it goes on. Shows nothing once the chat runs again.
export function LimitPauseBar({
	session,
	note = "",
	className,
}: {
	readonly session: AgentSession | undefined;
	readonly note?: string;
	readonly className?: string;
}) {
	const pause = shownPause(session);
	return session && pause ? <Bar session={session} pause={pause} note={note} className={className} /> : null;
}

function Bar({
	session,
	pause,
	note,
	className,
}: {
	readonly session: AgentSession;
	readonly pause: NonNullable<AgentSession["limitPause"]>;
	readonly note: string;
	readonly className: string | undefined;
}) {
	const view = pauseView(pause, useNow());
	const [pending, setPending] = useState(false);
	// What the user just picked, until the daemon has answered.
	const [picked, setPicked] = useState<boolean | null>(null);
	const name = agentNames[session.agent];
	return (
		<div className={cn("rounded-lg border px-3 py-2 text-xs", className)}>
			<div role="status">
				{view.kind === "uncertain" ? (
					<p className="text-attention">It is unknown whether the message to continue reached {name}.</p>
				) : view.kind === "reset" ? (
					<p>{name}'s usage limit has reset</p>
				) : (
					<>
						<p className="text-attention">{name} usage limit reached</p>
						<p className="text-muted-foreground">
							{view.kind === "unknownReset"
								? "Reset time unknown."
								: `Resets ${view.reset.today ? "today at " : ""}${view.reset.text}.`}
							{note}
						</p>
					</>
				)}
			</div>
			{view.kind === "waiting" ? (
				<label className="mt-2 flex w-fit items-center gap-2">
					<input
						type="checkbox"
						className="accent-primary"
						checked={picked ?? pause.continueAtReset}
						onChange={(event) => {
							if (picked !== null) return;
							setPicked(event.target.checked);
							void setContinueAtReset(session.id, event.target.checked).finally(() => setPicked(null));
						}}
					/>
					Continue {view.reset.today ? "at" : "on"} {view.reset.text}
				</label>
			) : (
				<Button
					size="sm"
					className="mt-2"
					disabled={pending}
					onClick={() => {
						setPending(true);
						void continueSession(session.id).finally(() => setPending(false));
					}}
				>
					Continue now
				</Button>
			)}
		</div>
	);
}

// " · resets 3:40 PM" for a paused chat in a list, while its reset is still ahead.
// It follows one chat, so the list around it does not render again for every other chat.
export function ResetNote({ sessionId }: { readonly sessionId: string | null }) {
	const session = useAppState((s) => s.sessions[sessionId ?? ""]);
	const now = useNow();
	const pause = shownPause(session);
	const view = pause && pauseView(pause, now);
	return view?.kind === "waiting" ? <> · resets {view.reset.text}</> : null;
}

export function LimitWait({ agent, resetsAt }: { readonly agent: AgentSession["agent"]; readonly resetsAt: string }) {
	const reset = resetTime(resetsAt, useNow());
	return (
		<>
			Waiting for {agentNames[agent]}'s usage limit{reset && `, resets ${reset.text}`}
		</>
	);
}
