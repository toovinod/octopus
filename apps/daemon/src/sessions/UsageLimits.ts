import { LocalDatabase, type LocalDatabaseError } from "../database/LocalDatabase.ts";
import { closedWindows, latestReset, windowKey } from "../agents/closedWindows.ts";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { UsageWindow } from "@repo/contracts/AgentSession";
import { setting } from "../database/schema.ts";
import { eq } from "drizzle-orm";

const CONTINUE_SETTING = "continueAtReset";
const decodeEnabled = Schema.decodeUnknownOption(Schema.Boolean);
// The windows that refuse work, by account. Saved, so a restart does not start work that would only hit the limit.
const CLOSED_SETTING = "closedUsageWindows";
const decodeClosed = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Array(UsageWindow)));

// The plan usage windows each account last reported, and whether new pauses continue by themselves.
// An account key is `${providerInstanceId}@${authEpoch}`, so signing in again starts without old windows.
export class UsageLimits extends Context.Service<
	UsageLimits,
	{
		record(account: string, window: UsageWindow): Effect.Effect<void>;
		windows(account: string): Effect.Effect<ReadonlyArray<UsageWindow>>;
		// When the account can work with this model again, or null if no window that is still closed rejected it.
		blockedUntil(account: string, model: string): Effect.Effect<string | null>;
		readonly continueByDefault: Effect.Effect<boolean, LocalDatabaseError>;
		setContinueByDefault(enabled: boolean): Effect.Effect<void, LocalDatabaseError>;
	}
>()("octopus/daemon/sessions/UsageLimits") {
	static readonly layer = Layer.effect(
		UsageLimits,
		Effect.gen(function* () {
			const database = yield* LocalDatabase;
			const accounts = new Map<string, Map<string, UsageWindow>>();
			const save = (key: string, value: unknown) =>
				database.query((db) =>
					db.insert(setting).values({ key, value }).onConflictDoUpdate({ target: setting.key, set: { value } }),
				);
			const [stored] = yield* database.query((db) => db.select().from(setting).where(eq(setting.key, CLOSED_SETTING)));
			for (const [account, windows] of Object.entries(Option.getOrElse(decodeClosed(stored?.value), () => ({}))))
				accounts.set(
					account,
					new Map(closedWindows(windows, yield* Clock.currentTimeMillis).map((window) => [windowKey(window), window])),
				);
			return UsageLimits.of({
				record: Effect.fnUntraced(function* (account: string, window: UsageWindow) {
					const seen = accounts.get(account) ?? new Map<string, UsageWindow>();
					const before = seen.get(windowKey(window));
					accounts.set(account, seen.set(windowKey(window), window));
					// Agents report usage all the time, so only a window that closes, opens or moves its reset is saved.
					const closed = window.status === "rejected";
					if (closed === (before?.status === "rejected") && (!closed || before?.resetsAt === window.resetsAt)) return;
					const now = yield* Clock.currentTimeMillis;
					const all = [...accounts].map(([key, windows]) => [key, closedWindows(windows.values(), now)] as const);
					yield* save(CLOSED_SETTING, Object.fromEntries(all.filter(([, windows]) => windows.length > 0))).pipe(
						Effect.catch((cause) =>
							Effect.logWarning("Could not save a closed usage window, so a restart forgets it", cause).pipe(
								Effect.annotateLogs({ account }),
							),
						),
					);
				}),
				windows: (account) => Effect.sync(() => [...(accounts.get(account)?.values() ?? [])]),
				blockedUntil: Effect.fnUntraced(function* (account: string, model: string) {
					const now = yield* Clock.currentTimeMillis;
					return latestReset(closedWindows(accounts.get(account)?.values() ?? [], now, model));
				}),
				continueByDefault: database
					.query((db) => db.select().from(setting).where(eq(setting.key, CONTINUE_SETTING)))
					.pipe(Effect.map(([row]) => Option.getOrElse(decodeEnabled(row?.value), () => false))),
				setContinueByDefault: Effect.fn("UsageLimits.setContinueByDefault")(function* (enabled: boolean) {
					yield* save(CONTINUE_SETTING, enabled);
				}),
			});
		}),
	);
}
