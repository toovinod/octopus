import { DaemonConnectionError, errorMessage } from "./daemonRuntime.ts";
import { useDaemonValue } from "./useDaemonValue.ts";
import { describe, expect, test } from "bun:test";
import { createRoot } from "react-dom/client";
import { createElement, act } from "react";

describe("DaemonConnectionError", () => {
	test("shows the reason the shell gave for the stopped daemon", () => {
		const error = new DaemonConnectionError({ cause: "Another Octopus is already running." });
		expect(errorMessage(error)).toBe("Another Octopus is already running.");
	});

	test("falls back to a plain message for any other failure", () => {
		expect(errorMessage(new DaemonConnectionError({ cause: new Error("ipc") }))).toBe(
			"Octopus could not reach its daemon.",
		);
	});
});

type PanelValue = ReturnType<typeof useDaemonValue<string>>;

function Panel({ load, report }: { load: () => Promise<string>; report: (value: PanelValue) => void }) {
	report(useDaemonValue(load, "pr"));
	return null;
}

test("a watch replacement survives an older read and allows the next reload", async () => {
	// The probe renders no elements, so React only needs an event target and a window.
	const container = { nodeType: 1, tagName: "DIV", addEventListener() {}, ownerDocument: { addEventListener() {} } };
	const previous = ["window", "IS_REACT_ACT_ENVIRONMENT"].map((key) => ({
		key,
		descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
	}));
	Object.assign(globalThis, { window: { HTMLIFrameElement: class {} }, IS_REACT_ACT_ENVIRONMENT: true });
	const root = createRoot(container as unknown as HTMLElement);
	let read = Promise.withResolvers<string>();
	let panel!: PanelValue;
	const report = (value: PanelValue) => {
		panel = value;
	};
	try {
		await act(() => root.render(createElement(Panel, { load: () => read.promise, report })));
		await act(async () => read.resolve("pending"));
		read = Promise.withResolvers<string>();
		await act(() => panel.reload());
		await act(() => panel.replace("finished"));
		await act(async () => read.resolve("pending"));
		expect(panel.loaded).toEqual({ state: "ready", value: "finished" });
		read = Promise.withResolvers<string>();
		await act(() => panel.reload());
		await act(() => panel.replace("approved"));
		await act(async () => read.reject(new Error("stale failure")));
		expect(panel.loaded).toEqual({ state: "ready", value: "approved" });
		read = Promise.withResolvers<string>();
		await act(() => panel.reload());
		await act(async () => read.resolve("merged"));
		expect(panel.loaded).toEqual({ state: "ready", value: "merged" });
	} finally {
		await act(() => root.unmount());
		for (const { key, descriptor } of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
