import { Palette, palettes, paletteValues } from "./palettes.ts";
import { Effect, Schema } from "effect";

// Preferences that belong to this window only, kept in localStorage.
export const Settings = Schema.Struct({
	followUpBehavior: Schema.Literals(["queue", "steer"]),
	sendShortcut: Schema.Literals(["enter", "modified"]),
	spellCheck: Schema.Boolean,
	leadReasoning: Schema.Literals(["hidden", "collapsed", "expanded"]),
	subagentReasoning: Schema.Literals(["hidden", "collapsed", "expanded"]),
	terminalSize: Schema.Literals(["12", "14", "16"]),
	cursorBlink: Schema.Boolean,
	favoriteModels: Schema.Array(Schema.String),
	recentModels: Schema.Array(Schema.String),
	darkPalette: Palette,
	lightPalette: Palette,
	fontSize: Schema.Literals(["small", "default", "large"]),
	desktopNotifications: Schema.Boolean,
	sound: Schema.Boolean,
	diffMode: Schema.Literals(["unified", "split"]),
	// The agent and model a new chat starts with, after the user picked them once.
	lastAgent: Schema.NullOr(Schema.Literals(["claude", "codex"])),
	lastModel: Schema.NullOr(Schema.String),
});
export type Settings = typeof Settings.Type;

export const defaultSettings: Settings = {
	followUpBehavior: "queue",
	sendShortcut: "enter",
	spellCheck: false,
	leadReasoning: "collapsed",
	subagentReasoning: "collapsed",
	terminalSize: "12",
	cursorBlink: true,
	favoriteModels: [],
	recentModels: [],
	darkPalette: palettes[0],
	lightPalette: palettes[1],
	fontSize: "default",
	desktopNotifications: true,
	sound: true,
	diffMode: "unified",
	lastAgent: null,
	lastModel: null,
};

const KEY = "octopus.settings";

// Storage can be missing or blocked (private windows, prerendering). Reads then find nothing and writes do nothing.
export const readStored = (key: string): string | null =>
	Effect.try(() => localStorage.getItem(key)).pipe(
		Effect.orElseSucceed(() => null),
		Effect.runSync,
	);

export const writeStored = (key: string, value: string) =>
	Effect.try(() => localStorage.setItem(key, value)).pipe(Effect.ignore, Effect.runSync);
const StoredSettings = Schema.fromJsonString(Settings);

// An older version may have saved another shape. The defaults then fill in what does not fit.
export const loadSettings = (): Settings =>
	Effect.fromNullishOr(readStored(KEY)).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))),
		Effect.map((saved) => {
			const settings = { ...defaultSettings };
			for (const [key, schema] of Object.entries(Settings.fields)) {
				const value = saved[key];
				if (Schema.is(schema)(value)) Object.assign(settings, { [key]: value });
			}
			return settings;
		}),
		Effect.orElseSucceed(() => defaultSettings),
		Effect.runSync,
	);

export const saveSettings = (settings: Settings) => writeStored(KEY, Schema.encodeSync(StoredSettings)(settings));

// The root size scales every rem in the UI, so one setting resizes the whole window.
const ROOT_FONT_SIZES = { small: "14px", default: "15px", large: "16px" } as const;

export const applyPalette = (settings: Settings) => {
	const root = document.documentElement;
	const p = root.classList.contains("light") ? settings.lightPalette : settings.darkPalette;
	for (const [key, value] of Object.entries(paletteValues(p))) root.style.setProperty(key, value);
};
export const applyFontSize = (settings: Settings) => {
	document.documentElement.style.fontSize = ROOT_FONT_SIZES[settings.fontSize];
};
