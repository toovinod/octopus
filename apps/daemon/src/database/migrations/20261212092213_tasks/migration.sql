CREATE TABLE `task` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`status` text NOT NULL,
	`state` text NOT NULL,
	CONSTRAINT `fk_task_workspaceId_workspace_id_fk` FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `taskWorkspace` ON `task` (`workspaceId`);--> statement-breakpoint
CREATE INDEX `taskStatus` ON `task` (`status`);