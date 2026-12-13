ALTER TABLE `monitor_checkpoint` ADD `evaluation_sequence` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE monitor_checkpoint SET evaluation_sequence = sequence;
