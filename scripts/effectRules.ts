import exceptions from "./effectExceptions.json" with { type: "json" };
import rules from "./effectRules.json" with { type: "json" };
import { relative } from "node:path";

type Finding = { file: string; start: number; line: number; name: string; message: string };
type Report = { diagnostics: Finding[]; summary: { filesChecked: number } };

const root = process.cwd();
const options = JSON.stringify({ diagnosticSeverity: Object.fromEntries(rules.map((rule) => [rule, "error"])) });

const projects: string[] = [];
for (const path of new Bun.Glob("{apps,packages}/*/package.json").scanSync()) {
	if ((await Bun.file(path).json()).dependencies?.effect) projects.push(path.replace("package.json", "tsconfig.json"));
}

const check = async (project: string): Promise<Finding[]> => {
	const args = ["diagnostics", "--project", `${root}/${project}`, "--format", "json", "--lspconfig", options];
	const child = Bun.spawn([process.execPath, "--bun", `${root}/node_modules/.bin/effect-tsgo`, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	// Findings also exit 1, so only a readable report over real files proves the checker ran.
	let report: Report;
	try {
		report = JSON.parse(stdout);
	} catch {
		throw Error(`Effect checker failed on ${project}\n${stderr || stdout}`);
	}
	if (!report.summary.filesChecked) throw Error(`Effect checker read no files in ${project}`);
	return report.diagnostics;
};

// A file imported by another package is reported by both.
const findings = new Map<string, Finding>();
for (const finding of (await Promise.all(projects.map(check))).flat()) {
	const file = relative(root, finding.file);
	if (file.includes("node_modules/") || !rules.includes(finding.name)) continue;
	findings.set(`${file}:${finding.start}:${finding.name}`, { ...finding, file });
}

const found = Map.groupBy(findings.values(), ({ file, name }) => `${file} ${name}`);
const allowed = new Map(
	Object.entries(exceptions).flatMap(([file, counts]) =>
		Object.entries(counts).map(([name, count]) => [`${file} ${name}`, count] as const),
	),
);
const errors: string[] = [];
for (const key of new Set([...found.keys(), ...allowed.keys()])) {
	const matches = found.get(key) ?? [];
	const limit = allowed.get(key) ?? 0;
	if (matches.length > limit) {
		errors.push(`${key}: ${matches.length} found, ${limit} allowed`);
		for (const { file, line, message } of matches) errors.push(`  ${file}:${line} ${message}`);
	} else if (matches.length < limit) {
		errors.push(`${key}: lower the count in scripts/effectExceptions.json from ${limit} to ${matches.length}`);
	}
}
if (errors.length) throw Error(errors.join("\n"));
