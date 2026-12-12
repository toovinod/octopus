import { WorkspaceRpcs } from "./WorkspaceRpcs.ts";
import { TerminalRpcs } from "./TerminalRpcs.ts";
import { ProjectRpcs } from "./ProjectRpcs.ts";
import { SessionRpcs } from "./SessionRpcs.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { FileRpcs } from "./FileRpcs.ts";
import { TaskRpcs } from "./TaskRpcs.ts";
import { GitRpcs } from "./GitRpcs.ts";
import { Schema } from "effect";

export class DaemonHealth extends Schema.Class<DaemonHealth>("DaemonHealth")({
	version: Schema.String,
}) {}

export class HealthRpcs extends RpcGroup.make(Rpc.make("health", { success: DaemonHealth })) {}

export const DaemonRpcs = HealthRpcs.merge(
	ProjectRpcs,
	WorkspaceRpcs,
	SessionRpcs,
	GitRpcs,
	FileRpcs,
	TerminalRpcs,
	TaskRpcs,
);
