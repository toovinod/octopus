"use client";
import { setPanel, openDialog } from "../lib/store.ts";

export function ThreadStart({ provider, path }: { provider: string; path: string }) {
	return (
		<section className="mx-auto flex max-w-md flex-col items-center gap-3 px-6 pt-[8vh] text-center">
			<svg
				aria-hidden="true"
				viewBox="0 0 132 72"
				className="w-32 text-primary"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.6"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<path
					d="M16 34h12q7 0 7 7t7 7h7m34-24h8q6 0 6-6t6-6h11M83 44h10q7 0 7 7t7 7h7"
					opacity=".6"
					strokeDasharray="3 4"
				/>
				<circle cx="13" cy="34" r="4" />
				<circle cx="118" cy="12" r="4" />
				<circle cx="118" cy="58" r="4" />
				<rect x="46" y="16" width="40" height="40" rx="13" fill="currentColor" fillOpacity=".1" />
				<path d="m56 31 6 5-6 5m10 0h9M35 11v10m-5-5h10m44 44v8m-4-4h8" />
			</svg>
			<h2 className="text-xl font-semibold tracking-tight">What would you like to build?</h2>
			<p className="max-w-full truncate text-sm text-muted-foreground" title={path}>
				{provider} · {path.split("/").filter(Boolean).at(-1) ?? path}
			</p>
			<div className="mt-2 flex flex-wrap justify-center gap-2 text-xs">
				{(["tasks", "files", "search"] as const).map((tab) => (
					<button
						type="button"
						className="rounded-full border px-3 py-1.5 hover:bg-accent"
						key={tab}
						onClick={() => (tab === "search" ? openDialog({ kind: "palette" }) : setPanel({ open: true, tab }))}
					>
						{tab === "tasks" ? "Manage agents" : tab === "files" ? "Explore files" : "Search threads"}
					</button>
				))}
			</div>
		</section>
	);
}
