ALTER TABLE `taskEffect` ADD `completionId` text;--> statement-breakpoint
ALTER TABLE `taskEffect` ADD `generation` text;--> statement-breakpoint
CREATE UNIQUE INDEX `taskEffectCompletion` ON `taskEffect` (`taskId`,`completionId`);