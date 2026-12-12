import { decodePalette, palettes, paletteValues } from "./palettes.ts";
import { test, expect } from "bun:test";
import { Option } from "effect";

test("the 14 palettes round-trip and supply hex colors to xterm", () => {
	expect(new Set(palettes.map((p) => p.name)).size).toBe(14);
	for (const palette of palettes) {
		expect(Option.getOrThrow(decodePalette(JSON.stringify(palette)))).toEqual(palette);
		const values = paletteValues(palette);
		for (const color of [values["--background"], values["--foreground"], values["--ring"]])
			expect(color).toMatch(/^#[a-f0-9]{6}$/i);
	}
});
test("imported palette values cannot inject CSS", () => {
	for (const accent of ["url(https://example.com)", "red;display:none", "#fff", "#zzzzzz"])
		expect(Option.isNone(decodePalette(JSON.stringify({ ...palettes[0], accent })))).toBe(true);
});
