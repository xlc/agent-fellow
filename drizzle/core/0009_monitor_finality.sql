CREATE TABLE `monitor_finality` (
	`genesis` text PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`hash` text NOT NULL,
	`number` integer NOT NULL
);
