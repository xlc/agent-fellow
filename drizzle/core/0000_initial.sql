CREATE TABLE `actions` (
	`id` text PRIMARY KEY NOT NULL,
	`dedup_key` text NOT NULL,
	`incident_id` text NOT NULL,
	`rule_id` text NOT NULL,
	`genesis` text NOT NULL,
	`evidence` text NOT NULL,
	`kind` text NOT NULL,
	`destination` text NOT NULL,
	`intent` text NOT NULL,
	`status` text NOT NULL,
	`next_attempt_at` integer,
	FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`genesis`,`evidence`) REFERENCES `observations`(`genesis`,`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `actions_dedup` ON `actions` (`dedup_key`);--> statement-breakpoint
CREATE INDEX `actions_due` ON `actions` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`action_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`status` text NOT NULL,
	`request` text NOT NULL,
	`receipt` text,
	FOREIGN KEY (`action_id`) REFERENCES `actions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `attempts_action_status` ON `attempts` (`action_id`,`status`);--> statement-breakpoint
CREATE TABLE `incidents` (
	`id` text PRIMARY KEY NOT NULL,
	`genesis` text NOT NULL,
	`check_id` text NOT NULL,
	`opening` text NOT NULL,
	`resolution` text,
	`status` text NOT NULL,
	FOREIGN KEY (`genesis`,`opening`) REFERENCES `observations`(`genesis`,`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`genesis`,`resolution`) REFERENCES `observations`(`genesis`,`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `incidents_open_check` ON `incidents` (`genesis`,`check_id`) WHERE "incidents"."status" = 'open';--> statement-breakpoint
CREATE TABLE `observations` (
	`genesis` text NOT NULL,
	`id` text NOT NULL,
	`sequence` integer NOT NULL,
	`block_hash` text NOT NULL,
	`block_number` integer NOT NULL,
	`check_id` text,
	`revision` text,
	`observed_at` integer NOT NULL,
	`payload` text NOT NULL,
	`orphaned` integer DEFAULT false NOT NULL,
	`incident_id` text,
	PRIMARY KEY(`genesis`, `id`),
	FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `observations_check_sequence` ON `observations` (`genesis`,`check_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `observations_block` ON `observations` (`genesis`,`block_hash`);