import { Schema } from "effect";

export const Palette = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)),
	mode: Schema.Literals(["dark", "light"]),
	background: Schema.String.check(Schema.isPattern(/^#[\da-f]{6}$/i)),
	foreground: Schema.String.check(Schema.isPattern(/^#[\da-f]{6}$/i)),
	accent: Schema.String.check(Schema.isPattern(/^#[\da-f]{6}$/i)),
});
export type Palette = typeof Palette.Type;
const dark = (name: string, background: string, foreground: string, accent: string): Palette => ({
	name,
	background,
	foreground,
	accent,
	mode: "dark",
});
const light = (name: string, background: string, foreground: string, accent: string): Palette => ({
	name,
	background,
	foreground,
	accent,
	mode: "light",
});
export const palettes = [
	dark("Octopus Ink", "#131318", "#eeedf5", "#b5a1ff"),
	light("Octopus Paper", "#faf9f6", "#292735", "#6544bb"),
	dark("Obsidian", "#08090b", "#f3f4f7", "#91baff"),
	dark("Graphite", "#202123", "#ececed", "#b8c7d6"),
	dark("Midnight", "#0c1525", "#dce9fd", "#7cd7ee"),
	dark("Carbon", "#171818", "#e4e7e5", "#92dfbc"),
	dark("Catppuccin Mocha", "#1e1e2e", "#cdd6f4", "#cba6f7"),
	dark("Tokyo Night", "#1a1b26", "#c0caf5", "#7aa2f7"),
	dark("Kanagawa", "#1f1f28", "#dcd7ba", "#e6c384"),
	dark("Rosé Pine", "#191724", "#e0def4", "#ebbcba"),
	dark("Nord", "#2e3440", "#eceff4", "#88c0d0"),
	dark("Gruvbox", "#282828", "#ebdbb2", "#fabd2f"),
	light("Solarized Light", "#fdf6e3", "#435963", "#1264a3"),
	dark("High Contrast", "#000000", "#ffffff", "#ffec60"),
] as const;
export const decodePalette = Schema.decodeUnknownOption(Schema.fromJsonString(Palette));
export function paletteValues(p: Palette) {
	const { background: bg, foreground: fg, accent } = p;
	const mix = (a: string, b: string, weight: number) => `color-mix(in srgb, ${a} ${weight}%, ${b})`;
	const border = mix(fg, bg, p.name === "High Contrast" ? 65 : 13);
	const hover = mix(accent, bg, 14);
	return {
		"--background": bg,
		"--foreground": fg,
		"--sidebar": mix(bg, p.mode === "dark" ? "black" : fg, p.mode === "dark" ? 80 : 96),
		"--sidebar-foreground": fg,
		"--card": mix(fg, bg, 4),
		"--popover": mix(fg, bg, 6),
		"--card-foreground": fg,
		"--popover-foreground": fg,
		"--primary": accent,
		"--primary-foreground": bg,
		"--secondary": mix(fg, bg, 8),
		"--secondary-foreground": fg,
		"--muted": mix(fg, bg, 7),
		"--muted-foreground": mix(fg, bg, 70),
		"--accent": hover,
		"--accent-foreground": fg,
		"--sidebar-accent": hover,
		"--sidebar-accent-foreground": fg,
		"--sidebar-primary": accent,
		"--sidebar-primary-foreground": bg,
		"--border": border,
		"--sidebar-border": border,
		"--input": mix(fg, bg, 23),
		"--ring": accent,
		"--sidebar-ring": accent,
		"--running": accent,
	};
}
