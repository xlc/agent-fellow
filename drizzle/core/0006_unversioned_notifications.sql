UPDATE actions
SET intent = json_remove(intent, '$.version')
WHERE kind IN ('notify', 'correction')
  AND json_type(intent, '$.version') IS NOT NULL;
--> statement-breakpoint
UPDATE attempts
SET request = json_remove(request, '$.version')
WHERE action_id IN (SELECT id FROM actions WHERE kind IN ('notify', 'correction'))
  AND json_type(request, '$.version') IS NOT NULL;
