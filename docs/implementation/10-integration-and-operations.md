# 10. Integration, benchmarks, and deployment

## Remaining deployment verification

- Run the selected production release on the intended host and node with the deployed watch set. Check genesis, runtime descriptors, RPC support, pin limits and retention. Repeat the [backup and restore drill](../operations.md#back-up-and-restore-a-release) with the deployment’s provider device.
- Verify delivery to authorized provider destinations, including the original receipt and a correlated fork correction. [Notification verification](09-notifications.md#remaining-verification)
- Verify the deployed governance prerequisites once the track, restricted proxy and destination call exist. [Governance acceptance](08-governance.md#acceptance)

## Benchmarks

Set production process and disk budgets from the selected host’s measurements. The [full Asset Hub restart drill](../operations.md#measure-monitor-restarts) verifies cold, warm, offline catch-up and missing-history rebuild, including pending outbox replay, WAL size and peak RSS. The [16,000-head retention run](../operations.md#measure-fixed-cardinality-retention) measures storage and memory after finality cleanup.

Measure end-to-end alert and correction latency on the intended providers. Report sample count, lag, failures, chain and runtime, service and node builds, host and watch-set size. Set operating budgets from those measurements. The private Asset Hub node has verified full-watch cold startup, ordered catch-up, missing-feed reconciliation and buffer overflow. [Live measurements](../operations.md#measure-the-live-asset-hub-monitor) · [Provisional delivery measurement](../operations.md#measure-provisional-alert-and-correction-delivery)

## Acceptance

Use the [V1 acceptance criteria](../v1-implementation-plan.md#verification-and-performance-acceptance) on the selected deployment. The [service integration tests](../../tests/integration) cover monitoring with Chopsticks state, runtime transitions, provisional delivery, fork correction, recovery and governance eligibility. Transaction submission is assumed to work.
