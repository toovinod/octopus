import type { AgentKind, AgentSession, LimitPause } from "@repo/contracts/AgentSession";
import { formatClockTime, formatDateTime } from "./format.ts";

export const agentNames = { claude: "Claude", codex: "Codex" } as const satisfies Record<AgentKind, string>;

// The pause a chat shows. A chat that runs again, or is just about to, shows none.
export const shownPause = (session: Pick<AgentSession, "status" | "limitPause"> | undefined): LimitPause | null => {
	const pause = session?.limitPause;
	if (!pause || pause.state === "continuing") return null;
	return session.status === "running" || session.status === "awaitingApproval" ? null : pause;
};

// "3:40 PM", or "Mar 4, 3:40 PM" when it is not today. Null when the time is unknown.
export const resetTime = (resetsAt: string | null, now: number) => {
	const clock = resetsAt === null ? null : formatClockTime(resetsAt);
	if (resetsAt === null || clock === null) return null;
	const today = new Date(resetsAt).toDateString() === new Date(now).toDateString();
	return { today, text: today ? clock : formatDateTime(resetsAt) };
};

// What the bar offers. Only a reset that is still ahead can be waited for.
export const pauseView = (pause: LimitPause, now: number) => {
	if (pause.state === "uncertain") return { kind: "uncertain" } as const;
	const reset = resetTime(pause.resetsAt, now);
	if (pause.resetsAt === null || reset === null) return { kind: "unknownReset" } as const;
	return Date.parse(pause.resetsAt) <= now ? ({ kind: "reset" } as const) : ({ kind: "waiting", reset } as const);
};
