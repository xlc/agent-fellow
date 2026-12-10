# Known ongoing issues

Native DOT issuance remains diagnostic while its accounting discrepancy is unresolved. Use a fixture with an evaluated finding to exercise known-issue handling. [Asset Hub accounting evidence](../operations.md#asset-hub-accounting-verification)

TODO. Let the owner acknowledge a specific known condition before the first matching alert or while its incident is open. Scope the acknowledgment to the chain, check, and matching condition. Keep the finding visible and continue recording its observations and block hashes. Apply the acknowledgment to notification decisions and retain existing governance eligibility rules.

## Acceptance

- A pre-existing matching finding stays visible without sending a new alert at startup or on later matching heads. An acknowledgment survives service restart and monitor state rebuild.
- Re-evaluate the match after a reorg. Continue sending corrections for prior alerts whose source block was orphaned. A different finding opens its own incident and follows the normal alert rules.
- A surviving evaluated pass closes the incident and ends its acknowledgment. A subsequent recurrence can alert again. Deferred or unsupported results preserve the open incident.
