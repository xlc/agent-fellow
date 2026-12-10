CREATE TABLE `chat_commands` (
	`provider_id` text NOT NULL,
	`event_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`issue_scope` text,
	`pass_sequence` integer,
	`reply` text NOT NULL,
	`handled_at` integer NOT NULL,
	PRIMARY KEY(`provider_id`, `event_id`)
);
--> statement-breakpoint
CREATE INDEX `chat_commands_scope` ON `chat_commands` (`issue_scope`,`pass_sequence`) WHERE issue_scope IS NOT NULL;--> statement-breakpoint
ALTER TABLE `actions` ADD `notification_provider_id` text;--> statement-breakpoint
UPDATE `actions` SET `notification_provider_id` = json_extract(intent, '$.notificationId')
WHERE kind IN ('notify', 'correction');--> statement-breakpoint
CREATE INDEX `observations_check_pass` ON `observations` (`genesis`,`check_id`,`sequence`) WHERE orphaned=0 AND script_state IS NOT 'pending'
        AND json_extract(payload,'$.outcome.status')='ok';
