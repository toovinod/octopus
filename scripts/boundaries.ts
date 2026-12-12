import { dirname, relative, resolve } from "node:path";
const scanner = new Bun.Transpiler({ loader: "tsx" });
const ts = new Bun.Transpiler({ loader: "ts" });

const paths = Bun.spawnSync(["git", "ls-files", "-z", "apps", "packages"]);
if (paths.exitCode !== 0) throw Error(paths.stderr.toString());
const errors: string[] = [];
for (const path of paths.stdout.toString().split("\0")) {
	if (!/\.tsx?$/.test(path) || /\/generated\/|^packages\/ui\/|\/authSchema.ts$/.test(path)) continue;
	const owner = path.split("/").slice(0, 2).join("/");
	if (/\/(utils|helpers)\.ts$|\/(common|misc)\//.test(path)) errors.push(path);
	const source = (await Bun.file(path).text()).replace(/^#!.*/, "");
	const report = (message: string) => errors.push(`${path} ${message}`);
	if (owner === "apps/daemon" && !/\.test\.ts$|\/(testing|fixtures)\//.test(path)) {
		if (/^[ \t]*(?:throw\s|try\s*\{)|\b(?:process|Bun)\.env\b/m.test(source))
			report("Use Effect errors and Config in daemon services");
		if (/\bEffect\.run(?:Promise|Sync|Fork)/.test(source) && !/(Shutdown|ClaudeAdapter|taskServer)\.ts$/.test(path))
			report("Effect execution outside a runtime boundary");
	}
	for (const { path: spec } of (path.endsWith(".tsx") ? scanner : ts).scanImports(source)) {
		if (spec.startsWith(".") && !relative(process.cwd(), resolve(dirname(path), spec)).startsWith(`${owner}/`))
			report("Cross-package relative import");
		if (owner === "apps/daemon" && /^@repo\/db-cloud(\/|$)/.test(spec)) report("Cloud database in local daemon");
		if (owner === "apps/web" && /^@repo\/(db-cloud|daemon)(\/|$)/.test(spec)) report("Backend dependency in renderer");
	}
}
if (errors.length) throw Error(errors.join("\n"));
