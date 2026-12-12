import { randomUUID } from "node:crypto";
import { Effect } from "effect";

// Independent of the clock and fiber-local random state, even for two turns in one millisecond.
export const makeUniqueId = Effect.sync(() => randomUUID());
