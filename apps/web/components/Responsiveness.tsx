import { inheritLaunchEnvironment, isDesktop, loginOnly } from "../lib/desktop.ts";
import { budgets, clearTimings, summary } from "../lib/responsiveness.ts";
import { Button } from "@repo/ui/components/button";
import { useEffect, useState } from "react";
const read = () => budgets.map(([name, target]) => ({ name, target, ...summary(name) }));
function LaunchEnvironment() {
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [brief, setBrief] = useState(false);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (!isDesktop()) return;
		let current = true;
		void Promise.all([inheritLaunchEnvironment(), loginOnly()]).then(
			([value, short]) => {
				if (current) {
					setEnabled(value);
					setBrief(short);
				}
			},
			() => {
				if (current) setFailed(true);
			},
		);
		return () => {
			current = false;
		};
	}, []);
	if (enabled === null && !failed) return null;
	return (
		<div className="space-y-2 border-b pb-4">
			<label className="flex items-center gap-2 font-medium">
				<input
					type="checkbox"
					checked={enabled === true}
					disabled={saving || enabled === null}
					onChange={(event) => {
						setSaving(true);
						setFailed(false);
						void inheritLaunchEnvironment(event.currentTarget.checked)
							.then(setEnabled, () => setFailed(true))
							.finally(() => setSaving(false));
					}}
				/>
				Skip login shell at startup
			</label>
			<p className="text-xs text-muted-foreground">
				Use the environment Octopus starts with to open faster. When launched from Finder, providers, Git tools and
				proxy settings from your shell may be unavailable. Restart Octopus to apply.
			</p>
			{enabled === false && (
				<>
					<label className="flex items-center gap-2 font-medium">
						<input
							type="checkbox"
							checked={brief}
							disabled={saving}
							onChange={(event) => {
								setSaving(true);
								setFailed(false);
								void loginOnly(event.currentTarget.checked)
									.then(setBrief, () => setFailed(true))
									.finally(() => setSaving(false));
							}}
						/>
						Use a noninteractive login shell
					</label>
					<p className="text-xs text-muted-foreground">
						Avoid loading interactive plugins at startup. Tools configured only in .zshrc or .bashrc may disappear.
						Restart Octopus to apply.
					</p>
				</>
			)}
			{failed && <p role="alert">Couldn’t access the startup preference.</p>}
		</div>
	);
}
export function Responsiveness() {
	const [rows, setRows] = useState(read);
	return (
		<div className="space-y-4 text-sm">
			<LaunchEnvironment />
			<p className="text-muted-foreground">
				Timings in milliseconds. Startup runs from native launch through a frame with the workspace list ready. Other
				actions measure time to the next animation frame. Thread history includes the daemon read and applying the
				latest page. Rendering may finish later.
			</p>
			<table className="w-full text-right text-xs tabular-nums">
				<thead>
					<tr className="text-muted-foreground">
						<th className="text-left">Action</th>
						<th>Samples</th>
						<th>Median</th>
						<th>95th %</th>
						<th>Target</th>
					</tr>
				</thead>
				<tbody>
					{rows.map(({ name, target, count, median, p95 }) => (
						<tr key={name} className="border-b">
							<th className="py-3 text-left font-medium">{name}</th>
							<td>{count}</td>
							<td>{median?.toFixed(1) ?? "—"}</td>
							<td className={p95 !== undefined && p95 >= target ? "font-semibold text-destructive" : undefined}>
								{p95?.toFixed(1) ?? "—"}
							</td>
							<td>&lt; {target}</td>
						</tr>
					))}
				</tbody>
			</table>
			<p className="text-xs text-muted-foreground">
				Chat scroll intervals measure consecutive animation frames with movement, including automatic scrolling. At 60
				Hz, a frame takes about 16.7 ms. The last 100 timings per action stay in this window until reset or closed. Try
				an action and return here to see its timing.
			</p>
			<Button
				variant="outline"
				size="sm"
				onClick={() => {
					clearTimings();
					setRows(read());
				}}
			>
				Reset timings
			</Button>
		</div>
	);
}
