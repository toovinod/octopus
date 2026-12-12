CREATE TABLE `taskEffect` (
	`id` text PRIMARY KEY,
	`taskId` text NOT NULL,
	`attempt` integer NOT NULL,
	`kind` text NOT NULL,
	`sender` text,
	`body` text NOT NULL,
	`status` text NOT NULL,
	`createdAt` text NOT NULL,
	CONSTRAINT `fk_taskEffect_taskId_task_id_fk` FOREIGN KEY (`taskId`) REFERENCES `task`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `taskEvent` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT,
	`workspaceId` text NOT NULL,
	`taskId` text NOT NULL,
	`attempt` integer NOT NULL,
	`kind` text NOT NULL,
	`at` text NOT NULL,
	`detail` text NOT NULL,
	`state` text NOT NULL,
	CONSTRAINT `fk_taskEvent_workspaceId_workspace_id_fk` FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `taskReceipt` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`fingerprint` text NOT NULL,
	`response` text,
	`createdAt` text NOT NULL,
	CONSTRAINT `fk_taskReceipt_workspaceId_workspace_id_fk` FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `taskRun` (
	`taskId` text NOT NULL,
	`attempt` integer NOT NULL,
	`sessionId` text,
	`workspaceId` text,
	`status` text NOT NULL,
	`startedAt` text NOT NULL,
	`updatedAt` text NOT NULL,
	`result` text NOT NULL,
	CONSTRAINT `fk_taskRun_taskId_task_id_fk` FOREIGN KEY (`taskId`) REFERENCES `task`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `taskEffectPending` ON `taskEffect` (`taskId`,`attempt`,`status`);--> statement-breakpoint
CREATE INDEX `taskEventWorkspace` ON `taskEvent` (`workspaceId`,`sequence`);--> statement-breakpoint
CREATE INDEX `taskEventLatest` ON `taskEvent` (`taskId`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `taskAttempt` ON `taskRun` (`taskId`,`attempt`);--> statement-breakpoint
CREATE INDEX `taskSession` ON `taskRun` (`sessionId`);