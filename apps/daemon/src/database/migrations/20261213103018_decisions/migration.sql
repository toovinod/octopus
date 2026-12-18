CREATE TABLE `decision_effect` (
	`id` text PRIMARY KEY,
	`cursor` integer NOT NULL UNIQUE,
	`state` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`owner` integer,
	`due` integer NOT NULL,
	CONSTRAINT `fk_decision_effect_cursor_decision_event_cursor_fk` FOREIGN KEY (`cursor`) REFERENCES `decision_event`(`cursor`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `decision_event` (
	`cursor` integer PRIMARY KEY AUTOINCREMENT,
	`projectId` text NOT NULL,
	`revision` integer NOT NULL,
	`commandId` text NOT NULL UNIQUE,
	`actor` text NOT NULL,
	`operation` text NOT NULL,
	`requestId` text NOT NULL,
	`digest` text NOT NULL,
	`label` text,
	`createdAt` integer NOT NULL,
	CONSTRAINT `fk_decision_event_projectId_project_id_fk` FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `decision_owner` (
	`slot` integer PRIMARY KEY,
	`environment` text NOT NULL,
	`epoch` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `decision_snapshot` (
	`projectId` text PRIMARY KEY,
	`revision` integer NOT NULL,
	`cursor` integer NOT NULL,
	`label` text,
	CONSTRAINT `fk_decision_snapshot_projectId_project_id_fk` FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `launch_receipt` (
	`origin` text NOT NULL,
	`operation` text NOT NULL,
	`digest` text NOT NULL,
	`bindingRef` text NOT NULL,
	`policyRevision` integer NOT NULL,
	`attemptId` text NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `decisionDue` ON `decision_effect` (`state`,`due`);--> statement-breakpoint
CREATE UNIQUE INDEX `decisionRevision` ON `decision_event` (`projectId`,`revision`);--> statement-breakpoint
CREATE UNIQUE INDEX `decisionKey` ON `decision_event` (`actor`,`operation`,`requestId`);--> statement-breakpoint
CREATE UNIQUE INDEX `launchScope` ON `launch_receipt` (`origin`,`operation`);