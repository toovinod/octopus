import { readStored, writeStored } from "./settings.ts";
import { Effect, Schema } from "effect";

const Shelf = Schema.Struct({
	pins: Schema.Array(Schema.String),
	archive: Schema.Array(Schema.String),
	unread: Schema.Array(Schema.String),
	closed: Schema.Array(Schema.String),
});
export type ThreadShelf = typeof Shelf.Type;
export const emptyShelf: ThreadShelf = { pins: [], archive: [], unread: [], closed: [] };
const key = "octopus.threads.v1";
const codec = Schema.fromJsonString(Shelf);
export const loadShelf = () =>
	Schema.decodeUnknownEffect(codec)(readStored(key)).pipe(
		Effect.orElseSucceed(() => emptyShelf),
		Effect.runSync,
	);
export const saveShelf = (shelf: ThreadShelf) => writeStored(key, Schema.encodeSync(codec)(shelf));
export function movePin(pins: readonly string[], id: string, before?: string) {
	if (id === before) return pins;
	const next = pins.filter((pin) => pin !== id);
	const index = before ? next.indexOf(before) : -1;
	next.splice(index < 0 ? next.length : index, 0, id);
	return next;
}
