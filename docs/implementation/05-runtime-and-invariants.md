# Chat providers and known ongoing issues

TODO. Let the owner acknowledge a specific known condition before the first matching alert or while its incident is open. Scope the acknowledgment to the chain, check, and matching condition. Keep the finding visible and continue recording its observations and block hashes. Apply the acknowledgment to notification decisions and retain existing governance eligibility rules.

## Chat providers

Configure multiple named `chatProviders`. Each notification route selects a provider and destination. The bundled script provider invokes the existing notification executable for outbound delivery and reconciliation using its current JSON contract.

Built-in chat providers also receive messages and commands. Normalize native actions, native slash commands, and supported text command patterns to the same core commands. Configure the provider account, allowed conversations, and allowed owner user IDs. The core verifies the requested condition or incident, records the acknowledgment once, and returns the outcome after commit.

## Acceptance

- Route alerts to two configured provider IDs in the same service run. Verify that routing through the script provider preserves the executable’s send and reconciliation contract.
- Verify a two-way provider receives messages and handles a status command and an acknowledgment. Confirm the recorded acknowledgment in chat. An action from another user or chat leaves the incident state intact. Duplicate delivery of the same action has a single effect.
- Use an evaluated finding fixture. A pre-existing matching finding stays visible without sending a new alert at startup or on later matching heads. Its acknowledgment survives service restart and monitor state rebuild.
- Re-evaluate acknowledgment matching after a reorg. Confirm that a different finding follows the normal alert rules and an acknowledgment still allows corrections for prior alerts whose source block was orphaned.
- An evaluated pass ends the acknowledgment so a subsequent recurrence can alert again. Deferred or unsupported results preserve the acknowledgment for the open incident.
