import { isConnectionDrop } from "./errorMessage.ts";
import type { Follow } from "./daemonRuntime.ts";

// Follows a daemon stream across dropped connections: when the connection drops, it attaches to the
// same stream again, and `onDrop` hears about it first. Any other failure would fail the same way on
// every attach, so it ends the follow through `onEnd` like the stream ending does. `onReattach` runs
// before each new attach, so the caller can drop what a replay will repeat, or reload what it missed.
export const followReattaching = <A>(
	follow: (handlers: Follow<A>) => () => void,
	handlers: Follow<A> & {
		readonly onReattach: () => void;
		readonly onDrop?: (error: unknown) => void;
	},
): (() => void) => {
	let stopped = false;
	let failures = 0;
	let stop: () => void = () => undefined;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const attach = () => {
		stop = follow({
			onItem: (item) => {
				if (stopped) return;
				failures = 0;
				handlers.onItem(item);
			},
			onEnd: (error) => {
				if (stopped) return;
				if (error !== null && isConnectionDrop(error)) {
					handlers.onDrop?.(error);
					retry = setTimeout(
						() => {
							handlers.onReattach();
							attach();
						},
						Math.min(30000, 500 * 2 ** failures++) * (0.5 + Math.random() / 2),
					);
					return;
				}
				handlers.onEnd?.(error);
			},
		});
	};
	attach();
	return () => {
		stopped = true;
		clearTimeout(retry);
		stop();
	};
};
