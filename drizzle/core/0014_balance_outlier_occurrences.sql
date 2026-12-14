DROP INDEX observations_event_sequence;
--> statement-breakpoint
CREATE INDEX observations_event_sequence ON observations (
  genesis, json_extract(payload,'$.source.hash'),
  coalesce(json_extract(payload,'$.outlier.kind'),'large-transfer'),
  coalesce(json_extract(payload,'$.transfer.index'),json_extract(payload,'$.outlier.account'),-1),
  sequence
) WHERE json_extract(payload,'$.kind')='event';
--> statement-breakpoint
UPDATE attempts SET status = 'unknown', finished_at = unixepoch() * 1000
WHERE status = 'running' AND action_id IN (
  SELECT id FROM actions WHERE incident_id IS NULL AND rule_id IN ('transfer-size','transfer-burst')
);
--> statement-breakpoint
UPDATE actions SET status = CASE status WHEN 'running' THEN 'unknown' ELSE 'superseded' END, next_attempt_at = NULL
WHERE incident_id IS NULL AND rule_id IN ('transfer-size','transfer-burst') AND status IN ('pending','running');
