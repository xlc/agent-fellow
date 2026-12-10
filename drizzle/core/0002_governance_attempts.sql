ALTER TABLE `actions` ADD `referendum_index` integer;--> statement-breakpoint
ALTER TABLE `attempts` ADD `signer_lane` text;--> statement-breakpoint
CREATE UNIQUE INDEX `attempts_active_signer` ON `attempts` (`signer_lane`) WHERE "attempts"."signer_lane" IS NOT NULL AND "attempts"."status" IN ('preparing','running','unknown');