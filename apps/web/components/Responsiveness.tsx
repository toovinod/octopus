import { budgets, clearTimings, summary } from "../lib/responsiveness.ts";
import { Button } from "@repo/ui/components/button";
import { useState } from "react";
const read = () => budgets.map(([name, target]) => ({ name, target, ...summary(name) }));
export function Responsiveness() {
	const [rows, setRows] = useState(read);
	return (
		<div className="space-y-4 text-sm">
			<p className="text-muted-foreground">
				Time to the next animation frame, in milliseconds. Thread history includes the daemon read and applying the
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
