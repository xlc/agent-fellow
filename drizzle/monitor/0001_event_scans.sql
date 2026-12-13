CREATE TABLE `event_progress` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`start` integer NOT NULL,
	`through` integer NOT NULL,
	`active` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `event_scans` (
	`hash` text PRIMARY KEY NOT NULL,
	`height` integer NOT NULL,
	`branch` text NOT NULL,
	`minimum` text NOT NULL,
	`live` integer NOT NULL,
	`matches` text NOT NULL,
	`error` text,
	`retry_at` integer
);
--> statement-breakpoint
CREATE INDEX `event_scans_branch_height` ON `event_scans` (`branch`,`height`);