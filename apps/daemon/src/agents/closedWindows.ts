import type { UsageWindow } from "@repo/contracts/AgentSession";

// Claude gives the windows of different models the same name, so the name alone does not tell them apart.
export const windowKey = ({ window, model = "" }: UsageWindow) => `${window} ${model}`;

// The windows that refuse work now, for one model or for any. A rejection whose reset has passed is old news.
export const closedWindows = (windows: Iterable<UsageWindow>, now: number, forModel?: string) =>
	[...windows].filter(
		({ status, resetsAt, model }) =>
			status === "rejected" &&
			(resetsAt === null || Date.parse(resetsAt) > now) &&
			(model === undefined || forModel === undefined || forModel.toLowerCase().includes(model)),
	);

// Work can go on only once the last of them opens. Null when none of them says when.
export const latestReset = (windows: ReadonlyArray<UsageWindow>) =>
	windows
		.flatMap(({ resetsAt }) => (resetsAt === null ? [] : [resetsAt]))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
