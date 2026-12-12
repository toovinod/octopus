import type { Workspace } from "@repo/contracts/Workspace";

export const threadTitle = (session: { title: string | null }) => session.title?.trim() || "New thread";

export const ordinaryWorkspace = (workspace: Pick<Workspace, "branch" | "kind"> | undefined) =>
	workspace !== undefined &&
	(workspace.kind === "inPlace" || !/^(task|checkpoint)-[a-f0-9]{48}$/.test(workspace.branch));
