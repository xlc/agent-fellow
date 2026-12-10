DROP INDEX `observations_script_branch`;--> statement-breakpoint
CREATE INDEX `observations_script_branch` ON `observations` (`genesis`,`script_state`,`block_number`) WHERE "observations"."script_state" IN ('pending','recheck','provisional');--> statement-breakpoint
UPDATE observations SET script_state='recheck'
WHERE script_state='pending' AND (genesis,id) IN (
  SELECT genesis,evidence FROM actions WHERE kind='notify'
);
