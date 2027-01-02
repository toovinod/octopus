import {
	DecisionError,
	EnvironmentId,
	CommandId,
	type LabelCommand,
	type LaunchKey,
} from "@repo/contracts/OrchestrationV2";
import { Context, Effect, Layer, Schema, Queue } from "effect";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import { createHash, randomUUID } from "node:crypto";
import type { SqlError } from "effect/sql/SqlError";

type Command = typeof LabelCommand.Type;
type Scope = Pick<Command, "environment" | "projectId" | "version">;
type Lookup = Scope & Pick<Command, "requestId">;
type EventRow = {
	commandId: string;
	effectId: string;
	revision: number;
	cursor: number;
	state: string;
	digest: string;
	projectId: string;
};
type Claim = { cursor: number; generation: number };
const reject = (code: DecisionError["code"]) => new DecisionError({ code });
const storage = (error: SqlError | DecisionError) =>
	error instanceof DecisionError
		? error
		: Object.assign(reject(error.isRetryable ? "Busy" : "Storage"), { cause: error });
const receipt = (row: EventRow) => ({
	commandId: Schema.decodeUnknownSync(CommandId)(row.commandId),
	effectId: row.effectId,
	revision: row.revision,
	cursor: row.cursor,
	state:
		row.state === "applied"
			? ("applied" as const)
			: row.state === "uncertain"
				? ("uncertain" as const)
				: ("accepted" as const),
});

// Only the authenticated local desktop RPC can reach this operation. No actor comes from input.
const actor = "local-desktop";
const operation = "project.label";
export const openDecisions = Effect.gen(function* () {
	const { sql } = yield* LocalDatabase;
	const atom = <A>(work: Effect.Effect<A, SqlError | DecisionError>) =>
		sql.withTransaction(work).pipe(Effect.mapError(storage));
	const owner = yield* atom(
		Effect.gen(function* () {
			const [row] = yield* sql<{
				environment: string;
				epoch: number;
			}>`INSERT INTO decision_owner(slot,environment,epoch) VALUES(1,${randomUUID()},1)
 ON CONFLICT(slot) DO UPDATE SET epoch=epoch+1 RETURNING environment,epoch`;
			if (!row) return yield* reject("Storage");
			yield* sql`UPDATE decision_effect SET state=CASE state WHEN 'sending' THEN 'uncertain' ELSE 'pending' END,owner=NULL
 WHERE state IN ('sending','claimed')`;
			// The event log is authoritative. Rebuild only the last applied value of each project.
			yield* sql`DELETE FROM decision_snapshot`;
			yield* sql`INSERT INTO decision_snapshot(projectId,revision,cursor,label)
 SELECT e.projectId,e.revision,e.cursor,e.label FROM decision_event e
 JOIN decision_effect f ON f.cursor=e.cursor WHERE f.state='applied'
 AND e.cursor IN (SELECT max(d.cursor) FROM decision_event d JOIN decision_effect a ON a.cursor=d.cursor
 WHERE a.state='applied' GROUP BY d.projectId)`;
			return { environment: Schema.decodeUnknownSync(EnvironmentId)(row.environment), epoch: row.epoch };
		}),
	);
	const protocol = (version: number) =>
		version === 2
			? Effect.succeed({
					version: 2 as const,
					environment: owner.environment,
					features: ["project.label", "decision.receipt", "decision.projection"],
				})
			: Effect.fail(reject("ProtocolMismatch"));
	const authorize = Effect.fn(function* (input: Scope) {
		yield* protocol(input.version);
		if (input.environment !== owner.environment) return yield* reject("WrongEnvironment");
		const [project] = yield* sql`SELECT id FROM project WHERE id=${input.projectId}`;
		if (!project) return yield* reject("NotFound");
	});
	const fence = Effect.gen(function* () {
		// Take the write lock before reading a revision, including across SQLite connections.
		const [current] =
			yield* sql`UPDATE decision_owner SET epoch=epoch WHERE slot=1 AND epoch=${owner.epoch} RETURNING epoch`;
		if (!current) return yield* reject("Fenced");
	});
	const lookup = (
		requestId: string,
	) => sql<EventRow>`SELECT e.*, f.id AS effectId,f.state FROM decision_event e JOIN decision_effect f ON e.cursor=f.cursor
 WHERE actor=${actor} AND operation=${operation} AND requestId=${requestId}`;
	const read = (input: Lookup) =>
		atom(
			Effect.gen(function* () {
				yield* authorize(input);
				const [row] = yield* lookup(input.requestId);
				if (!row || row.projectId !== input.projectId) return yield* reject("NotFound");
				return receipt(row);
			}),
		);
	const accept = (input: Command) =>
		atom(
			Effect.gen(function* () {
				yield* fence;
				yield* authorize(input);
				const { environment, projectId, expectedRevision, label, requestId } = input;
				const digest = createHash("sha256")
					.update(JSON.stringify([2, environment, projectId, expectedRevision, label]))
					.digest("hex");
				const [prior] = yield* lookup(requestId);
				if (prior) return prior.digest === digest ? receipt(prior) : yield* reject("KeyConflict");
				const [last] = yield* sql<{
					revision: number;
				}>`SELECT revision FROM decision_event WHERE projectId=${projectId} ORDER BY revision DESC LIMIT 1`;
				if ((last?.revision ?? 0) !== expectedRevision) return yield* reject("RevisionConflict");
				const commandId = randomUUID(),
					effectId = randomUUID(),
					now = Date.now();
				const [event] = yield* sql<{
					cursor: number;
				}>`INSERT INTO decision_event(projectId,revision,commandId,actor,operation,requestId,digest,label,createdAt)
 VALUES(${projectId},${expectedRevision + 1},${commandId},${actor},${operation},${requestId},${digest},${label},${now}) RETURNING cursor`;
				if (!event) return yield* reject("Storage");
				yield* sql`INSERT INTO decision_effect(id,cursor,state,due) VALUES(${effectId},${event.cursor},'pending',${now})`;
				return receipt({
					commandId,
					effectId,
					revision: expectedRevision + 1,
					cursor: event.cursor,
					state: "pending",
					digest,
					projectId,
				});
			}),
		);
	const claim = atom(
		Effect.gen(function* () {
			yield* fence;
			const [next] =
				yield* sql<Claim>`UPDATE decision_effect SET state='claimed',owner=${owner.epoch},generation=generation+1
 WHERE cursor=(SELECT f.cursor FROM decision_effect f JOIN decision_event e ON e.cursor=f.cursor
 WHERE f.state='pending' AND f.due<=${Date.now()} AND e.operation=${operation}
 AND e.revision=1+coalesce((SELECT revision FROM decision_snapshot WHERE projectId=e.projectId),0)
 ORDER BY f.cursor LIMIT 1) RETURNING cursor,generation`;
			return next;
		}),
	);
	const apply = ({ cursor, generation }: Claim) =>
		atom(
			Effect.gen(function* () {
				yield* fence;
				const [applied] =
					yield* sql`UPDATE decision_effect SET state='applied' WHERE cursor=${cursor} AND generation=${generation}
 AND owner=${owner.epoch} AND state='claimed' RETURNING id`;
				if (!applied) return yield* reject("Fenced");
				yield* sql`INSERT INTO decision_snapshot(projectId,revision,cursor,label)
 SELECT projectId,revision,cursor,label FROM decision_event WHERE cursor=${cursor}
 ON CONFLICT(projectId) DO UPDATE SET revision=excluded.revision,cursor=excluded.cursor,label=excluded.label`;
			}),
		);
	const reconcile = Effect.gen(function* () {
		while (true) {
			// A local projection has no external dispatch boundary. Roll its claim back on interruption.
			const advanced = yield* atom(
				Effect.gen(function* () {
					const next = yield* claim;
					if (!next) return false;
					yield* apply(next);
					return true;
				}),
			);
			if (!advanced) return;
		}
	});
	const projection = (input: Scope) =>
		atom(
			Effect.gen(function* () {
				yield* authorize(input);
				const [row] = yield* sql<{
					revision: number;
					watermark: number;
					label: string | null;
					pending: number;
					uncertain: number;
				}>`SELECT coalesce(s.revision,0) AS revision,coalesce(s.cursor,0) AS watermark,s.label,
 count(CASE WHEN f.state IN ('pending','claimed','sending') THEN 1 END) AS pending,
 count(CASE WHEN f.state='uncertain' THEN 1 END) AS uncertain
 FROM project p LEFT JOIN decision_snapshot s ON p.id=s.projectId LEFT JOIN decision_event e ON e.projectId=p.id
 LEFT JOIN decision_effect f ON f.cursor=e.cursor WHERE p.id=${input.projectId} GROUP BY p.id`;
				if (!row) return yield* reject("NotFound");
				return row;
			}),
		);
	yield* reconcile;
	// Only an already authorized destination may reserve a launch. No launch RPC exists in M02.
	const holdLaunch = (key: typeof LaunchKey.Type) =>
		atom(
			Effect.gen(function* () {
				yield* fence;
				const { origin, operation, attemptId, digest, bindingRef, policyRevision } = key;
				yield* sql`INSERT INTO launch_receipt(origin,operation,digest,bindingRef,policyRevision,attemptId,state)
 VALUES(${origin},${operation},${digest},${bindingRef},${policyRevision},${attemptId},'held')
 ON CONFLICT(origin,operation) DO NOTHING`;
				const [match] = yield* sql<{
					state: string;
				}>`SELECT state FROM launch_receipt WHERE origin=${origin} AND operation=${operation}
 AND attemptId=${attemptId} AND digest=${digest} AND bindingRef=${bindingRef} AND policyRevision=${policyRevision}`;
				if (!match) return yield* reject("KeyConflict");
				return match.state;
			}),
		);
	return { protocol, accept, claim, apply, read, projection, reconcile, holdLaunch };
});

const serveDecisions = Effect.gen(function* () {
	const store = yield* openDecisions;
	// Only wakeups coalesce. Every accepted command remains in SQLite across disconnects.
	const wake = yield* Queue.sliding<void>(1);
	yield* Queue.take(wake).pipe(
		Effect.andThen(store.reconcile),
		Effect.catch((error) =>
			Effect.gen(function* () {
				if (error.code === "Busy") {
					yield* Effect.sleep("100 millis");
					yield* Queue.offer(wake, undefined);
				} else {
					yield* Effect.logError("Decision projection paused", error).pipe(Effect.annotateLogs({ code: error.code }));
				}
			}),
		),
		Effect.forever,
		Effect.forkScoped,
	);
	const submit = (input: Command) =>
		store.accept(input).pipe(
			Effect.tap((result) => (result.state === "accepted" ? Queue.offer(wake, undefined) : Effect.void)),
			Effect.uninterruptible,
		);
	return { protocol: store.protocol, submit, read: store.read, projection: store.projection };
});
export class DecisionStore extends Context.Service<DecisionStore, Effect.Success<typeof serveDecisions>>()(
	"octopus/DecisionStore",
) {
	static readonly layer = Layer.effect(DecisionStore, serveDecisions);
}
