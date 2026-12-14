DELETE FROM outlier_windows;
--> statement-breakpoint
DELETE FROM outlier_policies;
--> statement-breakpoint
DELETE FROM outlier_blocks;
--> statement-breakpoint
DELETE FROM result_outbox
WHERE json_extract(CAST(frame AS TEXT),'$.outlier.kind') IN ('transfer-size','transfer-burst');
