import { Cause, Predicate } from "effect";
import { join } from "node:path";

// The fields that logs, spans, metrics and errors may record. Anything else is dropped and counted.
// Add one only when every value it can hold is made by Octopus or is a number, a boolean or a protocol's own
// code. Never add one that can hold text from a user, an agent, a command or a file, or a path, branch or URL.
const allowedFields = new Set([
	"action",
	"agent",
	"attempt",
	"code",
	"count",
	"exitCode",
	"files",
	"http.response.status_code",
	"http.status",
	"idleTimeout",
	"kind",
	"maxLength",
	"messageId",
	"method",
	"mode",
	"outcome",
	"pgid",
	"projectId",
	"reason",
	"resumed",
	"retryable",
	"scriptRunId",
	"sections",
	"sequence",
	"sessionId",
	"status",
	"subcommand",
	"syscall",
	"taskId",
	"terminalId",
	"verdict",
	"workspaceId",
]);

// A second check for an allowed field that is given the wrong value: a sentence or a path never fits.
const SAFE_TEXT = /^[\w.:-]{1,100}$/;

// Octopus makes every ID. A caller can send any word as one, and a failed lookup would record it.
const OWN_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

const isSafeValue = (name: string, value: unknown): value is string | number | boolean =>
	typeof value === "string"
		? name.endsWith("Id")
			? OWN_ID.test(value)
			: // Codex names its methods like "turn/start".
				SAFE_TEXT.test(name === "method" ? value.replace("/", ".") : value)
		: typeof value === "number" || typeof value === "boolean";

export type SafeFields = Record<string, string | number | boolean>;

export const safeFields = (fields: Readonly<Record<string, unknown>>) => {
	const kept: SafeFields = {};
	let dropped = 0;
	for (const [name, value] of Object.entries(fields)) {
		if (allowedFields.has(name) && isSafeValue(name, value)) kept[name] = value;
		else dropped++;
	}
	return { kept, dropped };
};

export interface SafeError {
	readonly type: string;
	readonly message: string;
	// The file and line in the daemon's own source.
	readonly at?: string;
}

const MAX_CAUSES = 5;
const NO_SAFE_DETAILS = "details left out";

// The packaged daemon's stack traces hold paths relative to apps/daemon, and the others absolute ones.
const SOURCE_ROOTS = [join(import.meta.dir, ".."), "src"].map((root) => root.replaceAll(/[^\w/]/g, "\\$&"));
const OWN_FRAME = new RegExp(`^\\s*at (?:[^/\\n]* )?\\(?(?:${SOURCE_ROOTS.join("|")})/([\\w./-]+\\.ts:\\d+)`, "m");

const locate = (error: Error) => {
	const stack = error.stack ?? "";
	// The stack starts with the message, which can itself hold lines that look like a frame. Only our own errors
	// make their message later, from their fields.
	const start = stack.indexOf(error.message);
	if (start === -1 && !Predicate.hasProperty(error, "_tag")) return undefined;
	return OWN_FRAME.exec(start === -1 ? stack : stack.slice(start + error.message.length))?.[1];
};

// An error's own message can hold a path, a command's output or a provider's reply, so the safe message is made
// from its allowed fields.
const describe = (error: unknown): SafeError => {
	if (!Predicate.isObject(error)) return { type: typeof error, message: NO_SAFE_DETAILS };
	const type = Predicate.hasProperty(error, "_tag") ? error._tag : error instanceof Error ? error.name : undefined;
	// Read by name, since an error can hide its fields from a copy.
	const named: Record<string, unknown> = {};
	for (const field of allowedFields) if (Predicate.hasProperty(error, field)) named[field] = error[field];
	const { kept } = safeFields(named);
	const message = Object.entries(kept).map(([field, value]) => `${field}=${value}`);
	const at = error instanceof Error ? locate(error) : undefined;
	return {
		type: typeof type === "string" && SAFE_TEXT.test(type) ? type : "Error",
		message: message.join(" ") || NO_SAFE_DETAILS,
		...(at === undefined ? {} : { at }),
	};
};

// The error and what caused it, outermost first. PlatformError and SqlError keep the cause in `reason`.
export const safeErrorChain = (error: unknown): ReadonlyArray<SafeError> => {
	const chain: Array<SafeError> = [];
	let current = error;
	while (current !== undefined && current !== null && chain.length < MAX_CAUSES) {
		chain.push(describe(current));
		const reason: unknown = Predicate.hasProperty(current, "reason") ? current.reason : undefined;
		const cause: unknown = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
		current = Predicate.isObject(reason) ? reason : cause;
	}
	return chain;
};

export const safeErrors = (cause: Cause.Cause<unknown>) =>
	cause.reasons.flatMap((reason) =>
		Cause.isFailReason(reason)
			? safeErrorChain(reason.error)
			: Cause.isDieReason(reason)
				? safeErrorChain(reason.defect)
				: [],
	);

// For Effect's exporters, which read errors from a cause.
export const toCause = (errors: ReadonlyArray<SafeError>) =>
	Cause.fromReasons(
		errors.map(({ type, message, at }) =>
			Cause.makeFailReason(
				Object.assign(new Error(message), { name: type, stack: `${type}: ${message}${at ? `\n    at ${at}` : ""}` }),
			),
		),
	);
