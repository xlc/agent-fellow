# Known on-chain issues

These records describe discrepancies verified at finalized Polkadot blocks sampled on 11 December 2026. Each issue includes its verification block, runtime, invariant ID, affected records, and a root-cause investigation updated on 12 December 2026. The status column summarizes the follow-up reads at the recorded blocks. Check newer finalized state before relying on these observations.

| Chain | Verified block | Finding | Follow-up as of 12 December 2026 |
| --- | ---: | --- | --- |
| Asset Hub | 24,261,329 | [Native holds exceed reserved balances](asset-hub-native-hold-shortfalls.md) | Still possible where unbacked legacy deposits remain; multiple mechanisms identified |
| Relay | 34,260,225 | [Registrar deposits exceed manager reserves](relay-registrar-deposit-shortfalls.md) | Observed lease-expiry trigger exhausted; other reserve changes not ruled out |
| Relay | 34,260,225 | [HRMP pending request counters are overstated](relay-hrmp-pending-request-counts.md) | Offboarding cleanup fixed; stale counters remain |
| Asset Hub | 24,261,329 | [Proxy lists contain duplicate and self-delegating definitions](asset-hub-proxy-definitions.md) | Legacy unsorted lists can still break edits; sorting migration pending |
| Collectives | 10,310,574 | [Scheduler lookups point to empty agenda slots](collectives-stale-scheduler-lookups.md) | Postponement loss fixed; stale lookups remain |
| Relay | 34,260,225 | [Session key ownership entries lack matching registrations](relay-stale-session-key-owners.md) | Identified partial-write path fixed; historical rows remain |

## Deferred state repair

All six findings still need on-chain state review or repair. Migration design is deferred. The [proxy sorting migration](https://github.com/polkadot-fellows/runtimes/issues/1298) is already tracked upstream; it does not resolve stored duplicates or self-delegations. The other records need their own targeted reconciliation, with the accounting basis confirmed before changing balances, holds, or deposits.

The Asset Hub hold finding may have security implications. This local branch contains account-level evidence and a currently reachable reserve-release path; coordinate private disclosure before pushing these documents or opening a public issue about it.
