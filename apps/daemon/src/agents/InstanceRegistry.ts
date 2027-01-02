import { RegistryError, type ChangeProvider, type RegistryView, ProviderRule } from "@repo/contracts/ProviderRegistry";
import { AgentKind, AgentAuthMode } from "@repo/contracts/AgentSession";
import { LocalDatabase } from "../database/LocalDatabase.ts";
import type { SqlError } from "effect/sql/SqlError";
import { Config, Effect, Schema } from "effect";
import { createHash } from "node:crypto";

export const profileId = (agent: AgentKind, billing: AgentAuthMode) => `${agent}:${billing}`;
const rev = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const entry = Schema.Struct({
	id: Schema.NonEmptyString,
	agent: AgentKind,
	billing: AgentAuthMode,
	displayName: Schema.optionalKey(Schema.String),
	globalEnabled: Schema.Boolean,
	authEpoch: rev,
	configRev: rev,
});
const rule = Schema.Struct({
	projectId: Schema.String,
	id: Schema.String,
	rule: ProviderRule,
	preferred: Schema.Boolean,
});
const registry = Schema.Struct({ revision: rev, profiles: Schema.Array(entry), rules: Schema.Array(rule) });
type Registry = typeof registry.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(registry));
const failure = (code: RegistryError["code"]) => new RegistryError({ code });
const storage = (cause: SqlError | RegistryError) =>
	cause instanceof RegistryError
		? Effect.fail(cause)
		: Effect.logWarning("Provider registry storage failed", cause).pipe(
				Effect.andThen(Effect.fail(failure("Storage"))),
			);
const key = "providerRegistry.v2";

export const makeInstanceRegistry = Effect.gen(function* () {
	const { sql } = yield* LocalDatabase;
	const admin = yield* Config.String("OCTOPUS_PROJECT_PROVIDERS").pipe(
		Config.withDefault("{}"),
		Effect.map(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(AgentKind))))),
	);
	const initial: Registry = {
		revision: 0,
		rules: [],
		profiles: AgentKind.literals.flatMap((agent) =>
			AgentAuthMode.literals.map((billing) => ({
				id: profileId(agent, billing),
				agent,
				billing,
				globalEnabled: true,
				authEpoch: 0,
				configRev: 0,
			})),
		),
	};
	yield* sql`INSERT INTO setting(key,value) VALUES(${key},${JSON.stringify(initial)}) ON CONFLICT(key) DO NOTHING`.pipe(
		Effect.catch(storage),
	);
	const read = Effect.gen(function* () {
		const [row] = yield* sql<{ value: string }>`SELECT value FROM setting WHERE key=${key}`;
		if (!row) return yield* failure("Storage");
		return yield* decode(row.value).pipe(
			Effect.tapError((cause) => Effect.logWarning("Could not decode the provider registry", cause)),
			Effect.mapError(() => failure("Storage")),
		);
	});
	const view = (state: Registry, projectId: string | null): RegistryView => ({
		revision: state.revision,
		projectId,
		instances: state.profiles.map((p) => {
			const override = state.rules.find((r) => r.projectId === projectId && r.id === p.id);
			const rule = override?.rule ?? "inherit";
			const forbidden = projectId !== null && admin[projectId] !== undefined && !admin[projectId].includes(p.agent);
			const enabled = !forbidden && (rule === "inherit" ? p.globalEnabled : rule === "enable");
			return {
				...p,
				displayName: p.displayName ?? `${p.agent} · ${p.billing === "apiKey" ? "API key" : "Subscription"}`,
				rule,
				enabled,
				preferred: enabled && !!override?.preferred,
				blocked: forbidden ? "administrator" : enabled ? null : "disabled",
			};
		}),
	});
	const check = Effect.fn(function* (version: number, projectId: string | null) {
		if (version !== 2) return yield* failure("ProtocolMismatch");
		if (projectId !== null) {
			const [found] = yield* sql`SELECT id FROM project WHERE id=${projectId}`;
			if (!found) return yield* failure("NotFound");
		}
	});
	const list = ({ version, projectId }: { version: number; projectId: string | null }) =>
		Effect.gen(function* () {
			yield* check(version, projectId);
			return view(yield* read, projectId);
		}).pipe(Effect.catch(storage));
	const update = (change: (state: Registry) => Effect.Effect<Registry, RegistryError | SqlError>) =>
		sql
			.withTransaction(
				Effect.gen(function* () {
					yield* sql`UPDATE setting SET key=key WHERE key=${key}`;
					const state = yield* read;
					const next = { ...(yield* change(state)), revision: state.revision + 1 };
					yield* sql`UPDATE setting SET value=${JSON.stringify(next)} WHERE key=${key}`;
					return next;
				}),
			)
			.pipe(Effect.catch(storage));
	// Bind a reported account to one credential generation without exposing it through the registry.
	const observe = Effect.fnUntraced(function* (id: string, epoch: number, account: string) {
		const fingerprint = createHash("sha256").update(id).update("\0").update(account.trim().toLowerCase()).digest("hex");
		const slot = `providerIdentity.${id}`;
		const value = `${epoch}:${fingerprint}`;
		const [known] = yield* sql<{ value: string }>`SELECT value FROM setting WHERE key=${slot}`;
		if (known?.value === value) return true;
		return yield* sql.withTransaction(
			Effect.gen(function* () {
				yield* sql`UPDATE setting SET key=key WHERE key=${key}`;
				const state = yield* read;
				if (state.profiles.find((p) => p.id === id)?.authEpoch !== epoch) return false;
				const [current] = yield* sql<{ value: string }>`SELECT value FROM setting WHERE key=${slot}`;
				const changed = current?.value.startsWith(`${epoch}:`) && current.value !== value;
				if (changed) {
					const next = {
						...state,
						revision: state.revision + 1,
						profiles: state.profiles.map((p) => (p.id === id ? { ...p, authEpoch: epoch + 1 } : p)),
					};
					yield* sql`UPDATE setting SET value=${JSON.stringify(next)} WHERE key=${key}`;
				}
				yield* sql`INSERT INTO setting(key,value) VALUES(${slot},${changed ? `${epoch + 1}:${fingerprint}` : value}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
				return !changed;
			}),
		);
	});

	const configure = ({ version, projectId, expectedRevision, instanceId, change }: ChangeProvider) =>
		update((state) =>
			Effect.gen(function* () {
				yield* check(version, projectId);
				if (state.revision !== expectedRevision) return yield* failure("RevisionConflict");
				const profile = view(state, projectId).instances.find((p) => p.id === instanceId);
				if (!profile) return yield* failure("NotFound");
				if (profile.blocked === "administrator") return yield* failure("Disabled");
				if (projectId === null) {
					if (change.kind !== "availability" || change.rule === "inherit") return yield* failure("InvalidRule");
					return {
						...state,
						profiles: state.profiles.map((p) =>
							p.id === instanceId ? { ...p, globalEnabled: change.rule === "enable", configRev: p.configRev + 1 } : p,
						),
					};
				}
				if (change.kind === "preference" && change.preferred && !profile.enabled) return yield* failure("Disabled");
				const rules = state.rules
					.filter((r) => r.projectId !== projectId || r.id !== instanceId)
					.map((r) =>
						r.projectId === projectId && change.kind === "preference" && change.preferred
							? { ...r, preferred: false }
							: r,
					);
				const rule = change.kind === "availability" ? change.rule : profile.rule;
				const preferred =
					change.kind === "preference"
						? change.preferred
						: profile.preferred && (rule === "enable" || (rule === "inherit" && profile.globalEnabled));
				if (rule !== "inherit" || preferred) rules.push({ projectId, id: instanceId, rule, preferred });
				return { ...state, rules };
			}),
		).pipe(Effect.map((s) => view(s, projectId)));
	const add = ({
		agent,
		displayName,
		expectedRevision,
	}: {
		agent: AgentKind;
		displayName: string;
		expectedRevision: number;
	}) =>
		update((state) =>
			Effect.gen(function* () {
				if (expectedRevision !== state.revision) return yield* failure("RevisionConflict");
				const name = displayName.trim();
				if (
					!name ||
					name.length > 64 ||
					state.profiles.some((p) => p.agent === agent && p.displayName?.toLowerCase() === name.toLowerCase())
				)
					return yield* failure("InvalidRule");
				const id = `${agent}:subscription:${crypto.randomUUID()}`;
				return {
					...state,
					profiles: [
						...state.profiles,
						{
							id,
							agent,
							billing: "subscription" as const,
							displayName: name,
							globalEnabled: true,
							authEpoch: 0,
							configRev: 0,
						},
					],
				};
			}),
		).pipe(Effect.map((s) => view(s, null)));
	const rotate = (agent: AgentKind, billing: AgentAuthMode, id = profileId(agent, billing)) =>
		update((s) =>
			Effect.succeed({
				...s,
				profiles: s.profiles.map((p) => (p.id === id ? { ...p, authEpoch: p.authEpoch + 1 } : p)),
			}),
		);
	return { list, configure, rotate, add, observe };
});
