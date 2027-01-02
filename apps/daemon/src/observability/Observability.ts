import {
	Cause,
	Clock,
	Config,
	ConfigProvider,
	Context,
	Effect,
	Exit,
	FileSystem,
	Layer,
	Logger,
	Metric,
	Option,
	Predicate,
	References,
	Tracer,
} from "effect";
import { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability";
import { type SafeFields, safeErrorChain, safeErrors, safeFields, toCause } from "./safeFields.ts";
import { PRIVATE_DIRECTORY_MODE } from "../database/LocalDatabase.ts";
import { type LogFile, makeLogFile } from "./makeLogFile.ts";
import { FetchHttpClient, HttpClient } from "effect/http";
import { DaemonConfig } from "../config/DaemonConfig.ts";
import { join } from "node:path";

export const LOG_DIRECTORY_NAME = "logs";
export const LOG_FILE_NAME = "daemon.log";
export const TRACE_FILE_NAME = "daemon.trace.ndjson";
const MEGABYTE = 1024 * 1024;
const FAST_QUERY_MILLIS = 50;
const METRICS_INTERVAL = "5 minutes";
// Three exporters stop one after another, and the daemon exits by force after eight seconds.
const EXPORT_SHUTDOWN_TIMEOUT = "1 second";

interface Exporters {
	readonly logger: Logger.Logger<unknown, void>;
	readonly tracer: Tracer.Tracer;
}

const isoTime = (milliseconds: number) => new Date(milliseconds).toISOString();
const toMillis = (nanoseconds: bigint) => Number(nanoseconds) / 1_000_000;
const droppedFields = (count: number) => (count === 0 ? {} : { droppedFields: count });

// For a developer who sets OCTOPUS_OTLP_URL. Everything it gets has passed the same filter as the files.
const makeExporters = Effect.gen(function* () {
	const url = yield* Config.String("OCTOPUS_OTLP_URL").pipe(Config.withDefault(""));
	if (url === "") return undefined;
	const options = (signal: string) =>
		({
			url: `${url.replace(/\/+$/, "")}/v1/${signal}`,
			resource: { serviceName: "octopusd" },
			shutdownTimeout: EXPORT_SHUTDOWN_TIMEOUT,
		}) as const;
	return yield* Effect.gen(function* () {
		yield* OtlpMetrics.make(options("metrics"));
		return {
			logger: yield* OtlpLogger.make(options("logs")),
			tracer: yield* OtlpTracer.make(options("traces")),
		} satisfies Exporters;
	}).pipe(
		// A server that never answers would otherwise hold every batch sent to it.
		Effect.updateService(HttpClient.HttpClient, HttpClient.timeout("10 seconds")),
		Effect.provide([FetchHttpClient.layer, OtlpExporter.layerFlusher, OtlpSerialization.layerJson]),
		// The exporters also read the OTEL_ variables of the user's shell, which are not meant for Octopus.
		Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
	);
});

const makeLogger = (file: LogFile, exporter: Exporters["logger"] | undefined) =>
	Logger.make<unknown, void>(({ cause, date, fiber, logLevel, message }) => {
		const parts = Array.isArray(message) ? message : [message];
		const text = typeof parts[0] === "string" ? parts[0] : "";
		const details = typeof parts[0] === "string" ? parts.slice(1) : parts;
		const errors = [...details.filter(Predicate.isObject).flatMap(safeErrorChain), ...safeErrors(cause)];
		const { kept, dropped } = safeFields(fiber.getRef(References.CurrentLogAnnotations));
		// Extra text in a log call has no name that could be allowed.
		const droppedCount = dropped + details.filter((detail) => typeof detail === "string").length;
		const span = Context.getOption(fiber.context, Tracer.ParentSpan);
		file.write({
			time: date.toISOString(),
			level: logLevel,
			message: text,
			...kept,
			...Option.match(span, {
				onNone: () => ({}),
				onSome: ({ traceId, spanId }) => ({ traceId, spanId }),
			}),
			...(errors.length === 0 ? {} : { errors }),
			...droppedFields(droppedCount),
		});
		if (exporter === undefined) return;
		// The exporter reads the fields from the fiber, so it gets one that only has the safe fields.
		const fields = { ...kept, ...droppedFields(droppedCount) };
		const getRef = (ref: Context.Reference<unknown>) =>
			ref === References.CurrentLogAnnotations ? fields : fiber.getRef(ref);
		exporter.log({
			cause: toCause(errors),
			date,
			fiber: Object.create(fiber, { getRef: { value: getRef } }),
			logLevel,
			message: text,
		});
	});

// Filters what a span is given before the span that is exported or kept in memory sees it.
class SafeSpan implements Tracer.Span {
	readonly _tag = "Span";
	readonly name: string;
	readonly parent: Tracer.Span["parent"];
	readonly annotations: Tracer.Span["annotations"];
	readonly links = [];
	readonly sampled: boolean;
	readonly kind: Tracer.SpanKind;
	status: Tracer.SpanStatus;
	private readonly inner: Tracer.Span;
	private readonly file: LogFile;
	private readonly fields: SafeFields = {};
	private dropped = 0;
	private isDatabase = false;

	constructor(inner: Tracer.Span, file: LogFile) {
		this.inner = inner;
		this.file = file;
		this.name = inner.name;
		this.parent = inner.parent;
		this.annotations = inner.annotations;
		this.sampled = inner.sampled;
		this.kind = inner.kind;
		this.status = inner.status;
	}

	get traceId() {
		return this.inner.traceId;
	}

	get spanId() {
		return this.inner.spanId;
	}

	get attributes() {
		return this.inner.attributes;
	}

	attribute(name: string, value: unknown) {
		if (name === "db.system.name") this.isDatabase = true;
		const { kept, dropped } = safeFields({ [name]: value });
		this.dropped += dropped;
		Object.assign(this.fields, kept);
		for (const [key, safe] of Object.entries(kept)) this.inner.attribute(key, safe);
	}

	// Effect copies every log line of a span into an event. The log file already has them, filtered.
	event() {}

	addLinks() {}

	end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
		if (this.status._tag === "Ended") return;
		const { startTime } = this.status;
		const durationMs = toMillis(endTime - startTime);
		const errors = Exit.isFailure(exit) ? safeErrors(exit.cause) : [];
		const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
		const safeExit = Exit.isSuccess(exit)
			? Exit.void
			: interrupted
				? Exit.interrupt()
				: Exit.failCause(toCause(errors));
		this.status = { _tag: "Ended", startTime, endTime, exit: safeExit };
		if (this.isDatabase && Exit.isSuccess(exit) && durationMs < FAST_QUERY_MILLIS) return;
		const { traceId, spanId } = this;
		this.file.write({
			time: isoTime(toMillis(startTime)),
			type: "span",
			name: this.name,
			durationMs,
			outcome: Exit.isSuccess(exit) ? "success" : interrupted ? "interrupted" : "failure",
			traceId,
			spanId,
			...Option.match(this.parent, { onNone: () => ({}), onSome: (parent) => ({ parentSpanId: parent.spanId }) }),
			...this.fields,
			...(errors.length === 0 ? {} : { errors }),
			...droppedFields(this.dropped),
		});
		if (this.dropped > 0) this.inner.attribute("droppedFields", this.dropped);
		this.inner.end(endTime, safeExit);
	}
}

// A request can name its own parent span, with any text as its IDs.
const hasOwnIds = ({ traceId, spanId }: Tracer.AnySpan) =>
	/^[\da-f]{32}$/.test(traceId) && /^[\da-f]{16}$/.test(spanId);

const makeTracer = (file: LogFile, inner: Tracer.Tracer) =>
	Tracer.make({
		span: (options) =>
			new SafeSpan(inner.span({ ...options, parent: Option.filter(options.parent, hasOwnIds), links: [] }), file),
	});

const writeMetrics = (file: LogFile) => {
	let last = "";
	return Effect.gen(function* () {
		const time = isoTime(yield* Clock.currentTimeMillis);
		const metrics = (yield* Metric.snapshot).flatMap((metric) => {
			if (metric.type !== "Histogram") return [];
			const { count, sum, min, max } = metric.state;
			return [{ name: metric.id, ...safeFields(metric.attributes ?? {}).kept, count, sum, min, max }];
		});
		const text = metrics.map(({ name, count, sum }) => `${name} ${count} ${sum}`).join();
		if (text === last) return;
		last = text;
		file.write({ time, type: "metrics", metrics });
	});
};

// The daemon's log and trace files, and the exporters when they are on. It wraps every other layer, so it also
// records their shutdown.
export const Observability = Layer.effectContext(
	Effect.gen(function* () {
		const { dataDir } = yield* DaemonConfig;
		const fs = yield* FileSystem.FileSystem;
		const directory = join(dataDir, LOG_DIRECTORY_NAME);
		// Made now so that Settings has a folder to open, and mkdir leaves an existing folder's mode alone.
		yield* fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }).pipe(
			Effect.andThen(fs.chmod(directory, PRIVATE_DIRECTORY_MODE)),
			Effect.catch((cause) => Effect.logWarning("Could not prepare the log folder", cause)),
		);
		const exporters = yield* makeExporters;
		const logs = yield* makeLogFile(directory, LOG_FILE_NAME, 5 * MEGABYTE);
		const traces = yield* makeLogFile(directory, TRACE_FILE_NAME, 10 * MEGABYTE);
		const summarize = writeMetrics(traces);
		yield* Effect.sleep(METRICS_INTERVAL).pipe(Effect.andThen(summarize), Effect.forever, Effect.forkScoped);
		yield* Effect.addFinalizer(() => summarize);
		const loggers = new Set(yield* Logger.CurrentLoggers).add(makeLogger(logs, exporters?.logger));
		return Context.make(Logger.CurrentLoggers, loggers).pipe(
			Context.add(Tracer.Tracer, makeTracer(traces, exporters?.tracer ?? Tracer.nativeTracer)),
		);
	}),
);
