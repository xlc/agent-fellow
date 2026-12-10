CREATE TABLE `applied_transitions` (
	`generation` text NOT NULL,
	`target_hash` text NOT NULL,
	`target_number` integer NOT NULL,
	`target` text NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`observations` text NOT NULL,
	PRIMARY KEY(`generation`, `target_hash`),
	FOREIGN KEY (`generation`) REFERENCES `state_generations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `monitor_checkpoint` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`genesis` text NOT NULL,
	`generation` text,
	`best` text,
	`finalized` text,
	`sequence` integer NOT NULL,
	FOREIGN KEY (`generation`) REFERENCES `state_generations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "checkpoint_singleton" CHECK("monitor_checkpoint"."singleton" = 1),
	CONSTRAINT "checkpoint_has_active_state" CHECK(("monitor_checkpoint"."generation" is null and "monitor_checkpoint"."best" is null and "monitor_checkpoint"."finalized" is null) or ("monitor_checkpoint"."generation" is not null and "monitor_checkpoint"."best" is not null and "monitor_checkpoint"."finalized" is not null))
);
--> statement-breakpoint
CREATE TABLE `state_generations` (
	`id` text PRIMARY KEY NOT NULL,
	`base` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `migration_observations` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `raw_storage` (
	`generation` text NOT NULL,
	`trie` blob NOT NULL,
	`key` blob NOT NULL,
	`value` blob NOT NULL,
	PRIMARY KEY(`generation`, `trie`, `key`),
	FOREIGN KEY (`generation`) REFERENCES `state_generations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `result_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`ordinal` integer NOT NULL,
	`frame` blob NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_outbox_order` ON `result_outbox` (`sequence`,`ordinal`);--> statement-breakpoint
CREATE TABLE `retractable_results` (
	`id` text PRIMARY KEY NOT NULL,
	`block_hash` text NOT NULL,
	`block_number` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `retractable_results_block` ON `retractable_results` (`block_number`,`block_hash`);--> statement-breakpoint
CREATE TABLE `runtime_metadata` (
	`id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`metadata_hash` text NOT NULL,
	`spec_name` text NOT NULL,
	`spec_version` integer NOT NULL,
	`metadata` blob NOT NULL
);
--> statement-breakpoint
CREATE TABLE `storage_undo` (
	`generation` text NOT NULL,
	`target_hash` text NOT NULL,
	`trie` blob NOT NULL,
	`key` blob NOT NULL,
	`value` blob,
	PRIMARY KEY(`generation`, `target_hash`, `trie`, `key`),
	FOREIGN KEY (`generation`) REFERENCES `state_generations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`generation`,`target_hash`) REFERENCES `applied_transitions`(`generation`,`target_hash`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `sync_events` (
	`id` integer PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`from_block` text NOT NULL,
	`to_block` text NOT NULL
);
