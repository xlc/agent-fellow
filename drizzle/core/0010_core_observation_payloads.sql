UPDATE observations SET payload = json_remove(payload, '$.version')
WHERE script_state IS NULL AND json_type(payload, '$.version') IS NOT NULL;
--> statement-breakpoint
UPDATE observations SET payload = json_remove(payload, '$.version', '$.runtime', '$.branch')
WHERE script_state IS NOT NULL;
