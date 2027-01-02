import type { UsageWindow } from "@repo/contracts/AgentSession";

// The windows that refuse work now. A rejection whose reset has passed is old news.
export const closedWindows = (windows: Iterable<UsageWindow>, now: number) =>
	[...windows].filter(
		({ status, resetsAt }) => status === "rejected" && (resetsAt === null || Date.parse(resetsAt) > now),
	);

// Work can go on only once the last of them opens. Null when none of them says when.
export const latestReset = (windows: ReadonlyArray<UsageWindow>) =>
	windows
		.flatMap(({ resetsAt }) => (resetsAt === null ? [] : [resetsAt]))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
