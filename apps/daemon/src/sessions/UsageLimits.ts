import { LocalDatabase, type LocalDatabaseError } from "../database/LocalDatabase.ts";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import type { UsageWindow } from "@repo/contracts/AgentSession";
import { setting } from "../database/schema.ts";
import { eq } from "drizzle-orm";

const CONTINUE_SETTING = "continueAtReset";
const decodeEnabled = Schema.decodeUnknownOption(Schema.Boolean);

// The plan usage windows each account last reported, and whether new pauses continue by themselves.
// An account key is `${providerInstanceId}@${authEpoch}`, so signing in again starts without old windows.
export class UsageLimits extends Context.Service<
	UsageLimits,
	{
		record(account: string, window: UsageWindow): Effect.Effect<void>;
		windows(account: string): Effect.Effect<ReadonlyArray<UsageWindow>>;
		// When the account can work again, or null if no window that is still closed rejected it.
		blockedUntil(account: string): Effect.Effect<string | null>;
		readonly continueByDefault: Effect.Effect<boolean, LocalDatabaseError>;
		setContinueByDefault(enabled: boolean): Effect.Effect<void, LocalDatabaseError>;
	}
>()("octopus/daemon/sessions/UsageLimits") {
	static readonly layer = Layer.effect(
		UsageLimits,
		Effect.gen(function* () {
			const database = yield* LocalDatabase;
			const accounts = new Map<string, Map<string, UsageWindow>>();
			return UsageLimits.of({
				record: (account, window) =>
					Effect.sync(() => {
						const seen = accounts.get(account) ?? new Map<string, UsageWindow>();
						accounts.set(account, seen.set(window.window, window));
					}),
				windows: (account) => Effect.sync(() => [...(accounts.get(account)?.values() ?? [])]),
				blockedUntil: Effect.fnUntraced(function* (account: string) {
					const now = yield* Clock.currentTimeMillis;
					const resets = [...(accounts.get(account)?.values() ?? [])].flatMap(({ status, resetsAt }) =>
						status === "rejected" && resetsAt !== null && Date.parse(resetsAt) > now ? [resetsAt] : [],
					);
					return resets.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
				}),
				continueByDefault: database
					.query((db) => db.select().from(setting).where(eq(setting.key, CONTINUE_SETTING)))
					.pipe(Effect.map(([row]) => Option.getOrElse(decodeEnabled(row?.value), () => false))),
				setContinueByDefault: Effect.fn("UsageLimits.setContinueByDefault")(function* (enabled: boolean) {
					yield* database.query((db) =>
						db
							.insert(setting)
							.values({ key: CONTINUE_SETTING, value: enabled })
							.onConflictDoUpdate({ target: setting.key, set: { value: enabled } }),
					);
				}),
			});
		}),
	);
}
