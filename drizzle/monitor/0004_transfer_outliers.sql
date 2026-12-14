CREATE TABLE `outlier_blocks` (
	`hash` text PRIMARY KEY NOT NULL,
	`height` integer NOT NULL,
	`branch` text NOT NULL,
	`facts` text NOT NULL,
	`findings` text NOT NULL,
	`burst_evaluated` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outlier_blocks_height` ON `outlier_blocks` (`height`);--> statement-breakpoint
CREATE INDEX `outlier_blocks_branch_height` ON `outlier_blocks` (`branch`,`height`);--> statement-breakpoint
CREATE TABLE `outlier_policies` (
	`start` integer PRIMARY KEY NOT NULL,
	`revision` text NOT NULL,
	`settings` text
);
--> statement-breakpoint
CREATE TABLE `outlier_windows` (
	`start` integer PRIMARY KEY NOT NULL,
	`end` integer NOT NULL,
	`policy` integer NOT NULL,
	`model` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `__new_event_scans` (
	`hash` text PRIMARY KEY NOT NULL,
	`height` integer NOT NULL,
	`branch` text NOT NULL,
	`minimum` text,
	`live` integer NOT NULL,
	`matches` text NOT NULL,
	`error` text,
	`retry_at` integer
);
--> statement-breakpoint
INSERT INTO `__new_event_scans`("hash", "height", "branch", "minimum", "live", "matches", "error", "retry_at") SELECT "hash", "height", "branch", "minimum", "live", "matches", "error", "retry_at" FROM `event_scans`;--> statement-breakpoint
DROP TABLE `event_scans`;--> statement-breakpoint
ALTER TABLE `__new_event_scans` RENAME TO `event_scans`;--> statement-breakpoint
CREATE INDEX `event_scans_branch_height` ON `event_scans` (`branch`,`height`);--> statement-breakpoint
CREATE INDEX `event_scans_empty_height` ON `event_scans` (`height`) WHERE "event_scans"."matches" = '[]';
