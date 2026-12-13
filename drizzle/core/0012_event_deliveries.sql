CREATE TEMP TABLE saved_attempts AS SELECT * FROM attempts ORDER BY rowid;--> statement-breakpoint
DROP TABLE attempts;--> statement-breakpoint
CREATE TABLE `__new_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`dedup_key` text NOT NULL,
	`incident_id` text,
	`rule_id` text NOT NULL,
	`genesis` text NOT NULL,
	`evidence` text NOT NULL,
	`kind` text NOT NULL,
	`notification_provider_id` text,
	`destination` text NOT NULL,
	`intent` text NOT NULL,
	`status` text NOT NULL,
	`next_attempt_at` integer,
	`referendum_index` integer,
	`governance_decision` text,
	FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`genesis`,`evidence`) REFERENCES `observations`(`genesis`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "actions_evidence_scope" CHECK(CASE
      WHEN json_extract(intent,'$.notice.kind')='event' THEN
        incident_id IS NULL AND kind IN ('notify','correction')
      ELSE incident_id IS NOT NULL END)
);
--> statement-breakpoint
INSERT INTO `__new_actions`("id", "dedup_key", "incident_id", "rule_id", "genesis", "evidence", "kind", "notification_provider_id", "destination", "intent", "status", "next_attempt_at", "referendum_index", "governance_decision") SELECT "id", "dedup_key", "incident_id", "rule_id", "genesis", "evidence", "kind", "notification_provider_id", "destination", "intent", "status", "next_attempt_at", "referendum_index", "governance_decision" FROM `actions`;--> statement-breakpoint
DROP TABLE `actions`;--> statement-breakpoint
ALTER TABLE `__new_actions` RENAME TO `actions`;--> statement-breakpoint
CREATE UNIQUE INDEX `actions_dedup` ON `actions` (`dedup_key`);--> statement-breakpoint
CREATE INDEX `actions_due` ON `actions` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `actions_evidence_kind` ON `actions` (`genesis`,`evidence`,`kind`);--> statement-breakpoint
CREATE INDEX observations_event_sequence ON observations
  (genesis, json_extract(payload,'$.source.hash'), json_extract(payload,'$.transfer.index'), sequence)
  WHERE json_extract(payload,'$.kind')='event';--> statement-breakpoint
CREATE TABLE attempts (
  id text PRIMARY KEY NOT NULL,
  action_id text NOT NULL REFERENCES actions(id),
  signer_lane text,
  started_at integer NOT NULL,
  finished_at integer,
  status text NOT NULL,
  request text NOT NULL,
  receipt text
);--> statement-breakpoint
INSERT INTO attempts (id,action_id,signer_lane,started_at,finished_at,status,request,receipt)
  SELECT id,action_id,signer_lane,started_at,finished_at,status,request,receipt FROM saved_attempts ORDER BY rowid;--> statement-breakpoint
DROP TABLE saved_attempts;--> statement-breakpoint
CREATE INDEX attempts_action_status ON attempts (action_id,status);--> statement-breakpoint
CREATE INDEX attempts_delivered_message ON attempts (json_extract(receipt,'$.receipt.messageId')) WHERE status='delivered';--> statement-breakpoint
CREATE UNIQUE INDEX attempts_active_signer ON attempts (signer_lane)
  WHERE signer_lane IS NOT NULL AND status IN ('preparing','running','unknown');
