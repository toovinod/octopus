"use client";
import { decodePalette, palettes, type Palette } from "../lib/palettes.ts";
import { updateSettings, useAppState } from "../lib/store.ts";
import { useTheme } from "next-themes";
import { Option } from "effect";
import { useState } from "react";

export function PalettePicker() {
	const { resolvedTheme, setTheme, theme } = useTheme();
	const settings = useAppState((s) => s.settings);
	const [error, setError] = useState("");
	const choose = (p: Palette) => {
		updateSettings(p.mode === "dark" ? { darkPalette: p } : { lightPalette: p });
		if (theme !== "system" || resolvedTheme !== p.mode) setTheme(p.mode);
	};
	const active = resolvedTheme === "light" ? settings.lightPalette : settings.darkPalette;
	return (
		<section className="space-y-3">
			<div className="flex items-center justify-between">
				<h3 className="font-medium">Color palettes</h3>
				<span className="text-xs text-muted-foreground">{active.name}</span>
			</div>
			<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
				{palettes.map((p) => (
					<button
						key={p.name}
						type="button"
						aria-pressed={p.name === active.name}
						className="rounded-lg border p-2 text-left text-xs transition-colors hover:border-ring aria-pressed:ring-2 aria-pressed:ring-ring"
						onClick={() => choose(p)}
					>
						<svg
							aria-hidden="true"
							viewBox="0 0 144 52"
							className="mb-2 w-full rounded"
							style={{ background: p.background }}
						>
							<rect x="0" y="0" width="39" height="52" fill={p.foreground} opacity=".08" />
							<path d="M8 10h20 M8 18h14 M8 26h21" stroke={p.foreground} strokeWidth="2" opacity=".55" />
							<circle cx="52" cy="12" r="4" fill={p.accent} />
							<path d="M62 12h46 M49 23h73 M49 29h51" stroke={p.foreground} strokeWidth="2" opacity=".8" />
							<rect x="49" y="37" width="84" height="10" rx="4" fill={p.foreground} opacity=".14" />
							<circle cx="127" cy="42" r="3" fill={p.accent} />
						</svg>
						{p.name}
					</button>
				))}
			</div>
			<div className="flex gap-4 text-xs">
				<label className="cursor-pointer hover:underline focus-within:underline">
					Import JSON
					<input
						className="sr-only"
						type="file"
						accept=".json"
						onChange={async (e) => {
							const file = e.target.files?.[0];
							e.target.value = "";
							if (!file) return;
							try {
								const decoded = decodePalette(file.size < 8192 ? await file.text() : "");
								if (Option.isSome(decoded)) {
									choose(decoded.value);
									setError("");
									return;
								}
							} catch {}
							setError("Choose a palette JSON file under 8 KB with a name, mode and three six-digit hex colors.");
						}}
					/>
				</label>
				<a
					className="hover:underline"
					download="octopus-palette.json"
					href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(active, null, 2))}`}
				>
					Export current
				</a>
			</div>
			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}
		</section>
	);
}
