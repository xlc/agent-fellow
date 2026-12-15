CREATE TABLE `event_gaps` (
	`height` integer PRIMARY KEY NOT NULL,
	`error` text NOT NULL,
	`retry_at` integer
);
--> statement-breakpoint
CREATE INDEX `event_gaps_due` ON `event_gaps` (`retry_at`);