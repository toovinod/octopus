import { DaemonHealth, HealthRpcs } from "@repo/contracts/DaemonRpcs";
import packageJson from "../../package.json" with { type: "json" };
import { WorkspaceRpcHandlers } from "./WorkspaceRpcHandlers.ts";
import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { TerminalRpcHandlers } from "./TerminalRpcHandlers.ts";
import { ProjectRpcHandlers } from "./ProjectRpcHandlers.ts";
import { SessionRpcHandlers } from "./SessionRpcHandlers.ts";
import { FileRpcHandlers } from "./FileRpcHandlers.ts";
import { GitRpcHandlers } from "./GitRpcHandlers.ts";
import { TaskRpcs } from "@repo/contracts/TaskRpcs";
import { Effect, Layer } from "effect";

const HealthRpcHandlers = HealthRpcs.toLayer({
	health: () => Effect.succeed(new DaemonHealth({ version: packageJson.version })),
});

export const DaemonRpcHandlers = Layer.mergeAll(
	HealthRpcHandlers,
	TaskRpcs.toLayer(
		Effect.gen(function* () {
			const tasks = yield* Orchestrator;
			return TaskRpcs.of({
				createTask: (input) => tasks.create(input),
				taskDiagnostics: ({ id, before }) => tasks.diagnostics(id, before),
				taskOrigin: ({ sessionId }) => tasks.origin(sessionId),
				watchTasks: ({ workspaceId }) => tasks.watch(workspaceId),
				listTasks: ({ workspaceId }) => tasks.list(workspaceId),
				controlTask: ({ id, action, text, requestId }) => tasks.control(id, action, text, requestId),
			});
		}),
	),
	ProjectRpcHandlers,
	WorkspaceRpcHandlers,
	SessionRpcHandlers,
	TerminalRpcHandlers,
	GitRpcHandlers,
	FileRpcHandlers,
);
