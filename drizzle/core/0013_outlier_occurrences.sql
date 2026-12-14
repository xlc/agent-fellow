DROP INDEX observations_event_sequence;
--> statement-breakpoint
CREATE INDEX observations_event_sequence ON observations (
  genesis, json_extract(payload,'$.source.hash'),
  coalesce(json_extract(payload,'$.outlier.kind'),'large-transfer'),
  coalesce(json_extract(payload,'$.transfer.index'),json_extract(payload,'$.outlier.transfer.index'),-1),
  sequence
) WHERE json_extract(payload,'$.kind')='event';
