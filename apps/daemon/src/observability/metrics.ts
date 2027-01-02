import type { AgentKind } from "@repo/contracts/AgentSession";
import type { TurnResult } from "@repo/contracts/AgentEvent";
import { Metric } from "effect";

// From a second to about nine hours, each bucket twice the one before.
const boundaries = Metric.exponentialBoundaries({ start: 1_000, factor: 2, count: 16 });

const turnDuration = Metric.histogram("octopus.turn.duration", {
	description: "How long a turn took. Its count per outcome is the number of turns.",
	boundaries,
	attributes: { unit: "ms" },
});

const taskQueueWait = Metric.histogram("octopus.task.queue_wait", {
	description: "How long a task waited in the queue before it started.",
	boundaries,
	attributes: { unit: "ms" },
});

// The system clock can be set back while something is measured, so a time is never below zero.
export const recordTurn = (agent: AgentKind, outcome: TurnResult["status"], milliseconds: number) =>
	Metric.update(Metric.withAttributes(turnDuration, { agent, outcome }), Math.max(0, milliseconds));

export const recordTaskQueueWait = (agent: AgentKind, milliseconds: number) =>
	Metric.update(Metric.withAttributes(taskQueueWait, { agent }), Math.max(0, milliseconds));
