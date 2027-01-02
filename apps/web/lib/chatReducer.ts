import type {
	AgentEvent,
	AgentQuestion,
	ApprovalDecision,
	ApprovalOutcome,
	ChatAgent,
	PlanOutcome,
	QuestionOutcome,
	ToolCall,
} from "@repo/contracts/AgentEvent";
import type { SessionEvent } from "@repo/contracts/SessionEvent";
import type { AgentMode } from "@repo/contracts/AgentSession";

type ApprovalRequest = Extract<AgentEvent, { type: "approval.requested" }>;
type RateLimit = Omit<Extract<AgentEvent, { type: "rateLimit.updated" }>, "type">;

export type ChatItem =
	| {
			readonly kind: "user";
			readonly key: string;
			readonly messageId: string;
			readonly text: string;
			readonly attachments: ReadonlyArray<{ readonly id: string; readonly mediaType: string }>;
	  }
	| { readonly kind: "assistant"; readonly key: string; readonly text: string; readonly streaming: boolean }
	| { readonly kind: "reasoning"; readonly key: string; readonly text: string; readonly streaming: boolean }
	| {
			readonly kind: "tool";
			readonly key: string;
			readonly tool: ToolCall;
			readonly status: "running" | "completed" | "failed" | "declined";
			readonly output: string | null;
	  }
	| {
			readonly kind: "approval";
			readonly key: string;
			readonly requestId: string;
			readonly approvalKind: ApprovalRequest["kind"];
			readonly summary: string;
			readonly reason: string | null;
			readonly choices: ReadonlyArray<ApprovalDecision>;
			readonly outcome: ApprovalOutcome | null;
	  }
	| {
			readonly kind: "plan";
			readonly key: string;
			readonly requestId: string;
			readonly text: string;
			readonly choices: ReadonlyArray<AgentMode>;
			readonly outcome: PlanOutcome | null;
	  }
	| {
			readonly kind: "question";
			readonly key: string;
			readonly requestId: string;
			readonly questions: ReadonlyArray<AgentQuestion>;
			readonly outcome: QuestionOutcome | null;
	  }
	| { readonly kind: "handoff"; readonly key: string; readonly from: ChatAgent; readonly to: ChatAgent }
	| { readonly kind: "notice"; readonly key: string; readonly tone: "error" | "warning"; readonly text: string };

export interface ChatState {
	readonly sessionId: string;
	readonly items: ReadonlyArray<ChatItem>;
	// Item key to its position in items, so a delta updates its message without a search.
	readonly positions: Readonly<Record<string, number>>;
	// Keys stay valid when older pages move the active rows.
	readonly streamingKeys: ReadonlySet<string>;
	// The last stored event applied. Resubscribing starts after it.
	readonly lastSequence: number;
	// The oldest stored event loaded, or null before any. Sequences start at 0, so older pages exist while it is above 0.
	readonly firstSequence: number | null;
	// Answers to approvals asked before the loaded history starts. An older page shows them on its requests.
	readonly earlierOutcomes: Readonly<Record<string, ApprovalOutcome>>;
	// The same for plans.
	readonly earlierPlanOutcomes: Readonly<Record<string, PlanOutcome>>;
	// And for questions.
	readonly earlierQuestionOutcomes: Readonly<Record<string, QuestionOutcome>>;
	readonly usage: { readonly contextTokens: number; readonly contextWindow: number | null } | null;
	readonly rateLimit: RateLimit | null;
}

// Every key has a non-numeric kind prefix. Positions are inserted in timeline
// order, including when prependEvents rebuilds the index from the oldest page.
export function timelineRows(positions: ChatState["positions"], hideReasoning: boolean) {
	const all = Object.keys(positions);
	const keys = hideReasoning ? all.filter((key) => !key.startsWith("reasoning:")) : all;
	return { keys, getItemKey: (index: number) => keys[index] ?? index };
}

export const emptyChat = (sessionId: string): ChatState => ({
	sessionId,
	items: [],
	positions: {},
	streamingKeys: new Set(),
	lastSequence: -1,
	firstSequence: null,
	earlierOutcomes: {},
	earlierPlanOutcomes: {},
	earlierQuestionOutcomes: {},
	usage: null,
	rateLimit: null,
});

// Applies a batch of events with one copy of the item list, however many events arrive.
export const applyEvents = (state: ChatState, events: ReadonlyArray<SessionEvent>): ChatState => {
	const items = state.items.slice();
	const streamingKeys = new Set(state.streamingKeys);
	// Copied only when a new item arrives. Most batches are deltas to a message that already has a position.
	let positions = state.positions;
	let ownPositions: Record<string, number> | null = null;
	let { lastSequence, firstSequence, earlierOutcomes, earlierPlanOutcomes, earlierQuestionOutcomes, usage, rateLimit } =
		state;

	const put = (item: ChatItem) => {
		if (item.kind === "assistant" || item.kind === "reasoning") {
			if (item.streaming) streamingKeys.add(item.key);
			else streamingKeys.delete(item.key);
		}
		const at = positions[item.key];
		if (at === undefined) {
			ownPositions ??= { ...positions };
			ownPositions[item.key] = items.length;
			positions = ownPositions;
			items.push(item);
		} else {
			items[at] = item;
		}
	};
	const find = (key: string) => {
		const at = positions[key];
		return at === undefined ? undefined : items[at];
	};

	for (const { sequence, event } of events) {
		if (sequence !== null) {
			// A resubscribe can replay events this state already holds.
			if (sequence <= lastSequence) continue;
			lastSequence = sequence;
			firstSequence ??= sequence;
		}
		switch (event.type) {
			case "user.message":
				put({
					kind: "user",
					key: `user:${event.itemId}`,
					messageId: event.itemId,
					text: event.text,
					attachments: event.attachments,
				});
				break;
			case "message.delta": {
				const key = `message:${event.itemId}`;
				const current = find(key);
				// A snapshot read before the item completed can arrive after its stored completion.
				if (current?.kind === "assistant" && !current.streaming) break;
				const text = current?.kind === "assistant" && !event.snapshot ? current.text + event.text : event.text;
				put({ kind: "assistant", key, text, streaming: true });
				break;
			}
			case "message.completed":
				put({ kind: "assistant", key: `message:${event.itemId}`, text: event.text, streaming: false });
				break;
			case "reasoning.delta": {
				const key = `reasoning:${event.itemId}`;
				const current = find(key);
				// A snapshot read before the item completed can arrive after its stored completion.
				if (current?.kind === "reasoning" && !current.streaming) break;
				const text = current?.kind === "reasoning" && !event.snapshot ? current.text + event.text : event.text;
				put({ kind: "reasoning", key, text, streaming: true });
				break;
			}
			case "reasoning.completed":
				put({ kind: "reasoning", key: `reasoning:${event.itemId}`, text: event.text, streaming: false });
				break;
			case "tool.started":
				put({ kind: "tool", key: `tool:${event.itemId}`, tool: event.tool, status: "running", output: null });
				break;
			case "tool.delta": {
				const current = find(`tool:${event.itemId}`);
				if (current?.kind !== "tool" || current.status !== "running") break;
				const output = (event.snapshot ? "" : (current.output ?? "")) + event.text;
				put({ ...current, output: output.length > 64000 ? `…${output.slice(-64000)}` : output });
				break;
			}
			case "tool.completed":
				put({
					kind: "tool",
					key: `tool:${event.itemId}`,
					tool: event.tool,
					status: event.status,
					output: event.output,
				});
				break;
			case "approval.requested":
				put({
					kind: "approval",
					key: `approval:${event.requestId}`,
					requestId: event.requestId,
					approvalKind: event.kind,
					summary: event.summary,
					reason: event.reason,
					choices: event.choices,
					outcome: null,
				});
				break;
			case "approval.resolved": {
				const current = find(`approval:${event.requestId}`);
				if (current?.kind === "approval") put({ ...current, outcome: event.outcome });
				else earlierOutcomes = { ...earlierOutcomes, [event.requestId]: event.outcome };
				break;
			}
			case "plan.proposed":
				put({
					kind: "plan",
					key: `plan:${event.requestId}`,
					requestId: event.requestId,
					text: event.text,
					choices: event.choices,
					outcome: null,
				});
				break;
			case "plan.resolved": {
				const current = find(`plan:${event.requestId}`);
				if (current?.kind === "plan") put({ ...current, outcome: event.outcome });
				else earlierPlanOutcomes = { ...earlierPlanOutcomes, [event.requestId]: event.outcome };
				break;
			}
			case "question.asked":
				put({
					kind: "question",
					key: `question:${event.requestId}`,
					requestId: event.requestId,
					questions: event.questions,
					outcome: null,
				});
				break;
			case "question.resolved": {
				const current = find(`question:${event.requestId}`);
				if (current?.kind === "question") put({ ...current, outcome: event.outcome });
				else earlierQuestionOutcomes = { ...earlierQuestionOutcomes, [event.requestId]: event.outcome };
				break;
			}
			case "turn.completed":
				for (const key of streamingKeys) {
					const index = positions[key];
					if (index === undefined) continue;
					const item = items[index];
					if (!item) continue;
					if ((item.kind === "assistant" || item.kind === "reasoning") && item.streaming) {
						items[index] = { ...item, streaming: false };
					}
				}
				streamingKeys.clear();
				if (event.result.status === "interrupted") {
					put({ kind: "notice", key: `turn:${event.turnId}`, tone: "warning", text: "Interrupted" });
				} else if (event.result.status === "failed") {
					put({ kind: "notice", key: `turn:${event.turnId}`, tone: "error", text: event.result.message });
				}
				break;
			case "error":
				put({
					kind: "notice",
					key: `error:${sequence ?? items.length}`,
					tone: event.willRetry ? "warning" : "error",
					text: event.message,
				});
				break;
			case "context.handedOff":
				put({ kind: "handoff", key: `handoff:${sequence}`, from: event.from, to: event.to });
				break;
			case "usage.updated":
				usage = { contextTokens: event.contextTokens, contextWindow: event.contextWindow };
				break;
			case "rateLimit.updated": {
				const { type: _, ...limit } = event;
				rateLimit = limit;
				break;
			}
			// The session itself carries these, through watchSessions.
			case "session.started":
			case "mode.changed":
				break;
		}
	}
	return {
		sessionId: state.sessionId,
		items,
		positions,
		streamingKeys,
		lastSequence,
		firstSequence,
		earlierOutcomes,
		earlierPlanOutcomes,
		earlierQuestionOutcomes,
		usage,
		rateLimit,
	};
};

// Puts an older page of stored events before what the chat holds. An item both parts touch, like a tool
// started before the page boundary and finished after it, keeps its older place and its newer state.
export const prependEvents = (state: ChatState, older: ReadonlyArray<SessionEvent>): ChatState => {
	const earlier = applyEvents(emptyChat(state.sessionId), older);
	const items = earlier.items.slice();
	const positions: Record<string, number> = { ...earlier.positions };
	for (const item of state.items) {
		const at = positions[item.key];
		if (at === undefined) {
			positions[item.key] = items.length;
			items.push(item);
		} else {
			items[at] = item;
		}
	}
	const unmatched: Record<string, ApprovalOutcome> = {};
	for (const [requestId, outcome] of Object.entries(state.earlierOutcomes)) {
		const at = positions[`approval:${requestId}`];
		const item = at === undefined ? undefined : items[at];
		if (at !== undefined && item?.kind === "approval") items[at] = { ...item, outcome };
		else unmatched[requestId] = outcome;
	}
	const unmatchedPlans: Record<string, PlanOutcome> = {};
	for (const [requestId, outcome] of Object.entries(state.earlierPlanOutcomes)) {
		const at = positions[`plan:${requestId}`];
		const item = at === undefined ? undefined : items[at];
		if (at !== undefined && item?.kind === "plan") items[at] = { ...item, outcome };
		else unmatchedPlans[requestId] = outcome;
	}
	const unmatchedQuestions: Record<string, QuestionOutcome> = {};
	for (const [requestId, outcome] of Object.entries(state.earlierQuestionOutcomes)) {
		const at = positions[`question:${requestId}`];
		const item = at === undefined ? undefined : items[at];
		if (at !== undefined && item?.kind === "question") items[at] = { ...item, outcome };
		else unmatchedQuestions[requestId] = outcome;
	}
	return {
		...state,
		streamingKeys:
			earlier.streamingKeys.size === 0
				? state.streamingKeys
				: new Set([
						...state.streamingKeys,
						...Array.from(earlier.streamingKeys).filter((key) => state.positions[key] === undefined),
					]),
		items,
		positions,
		firstSequence: earlier.firstSequence ?? state.firstSequence,
		earlierOutcomes: { ...earlier.earlierOutcomes, ...unmatched },
		earlierPlanOutcomes: { ...earlier.earlierPlanOutcomes, ...unmatchedPlans },
		earlierQuestionOutcomes: { ...earlier.earlierQuestionOutcomes, ...unmatchedQuestions },
		usage: state.usage ?? earlier.usage,
		rateLimit: state.rateLimit ?? earlier.rateLimit,
	};
};
