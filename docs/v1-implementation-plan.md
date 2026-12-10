# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

## Implementation sequence

| Work | Order and dependencies |
| --- | --- |
| [05. Runtime and invariants](implementation/05-runtime-and-invariants.md) | Investigate the pinned issuance discrepancy. Keep native DOT accounting diagnostic until the formula is verified. |
| [06. Monitor orchestration](implementation/06-monitor-orchestration.md) | Measure the production writer with the intended watch set. |
| [07. Core, incidents, and scripts](implementation/07-core-incidents-and-scripts.md) | Connect governance dispatch and recovery to current monitor evidence. |
| [08. Governance](implementation/08-governance.md) | Verify the intended runtime and build against the core action contract from 07. |
| [09. Notifications](implementation/09-notifications.md) | Verify notification delivery against the deployment destinations. |
| [10. Integration and operations](implementation/10-integration-and-operations.md) | Measure representative replication, restart and delivery workloads. Verify remaining deployment and provider scenarios. |

## Files and main implementation responsibilities

Paths below are relative to the repository root.

### State monitor

The monitor entry point in `src/monitor/main.ts` runs one transition writer. `monitor.ts` and `output.ts` own the pipe session. `head-buffer.ts` coalesces or queues heads and enforces the run deadline. `checkpoint.ts` prepares and commits generation changes and coordinates rollback with `synchronizer.ts`. Pinned reads and feed application live in `snapshot.ts` and `transition.ts`.

### Runtime and invariant lifecycle

`src/runtime/registry.ts` resolves pinned installed and execution metadata, codecs and watch declarations. `src/invariants/runner.ts` owns selection, branch lifetime and settlement. `src/runtime/migrations.ts` tracks migration observations, with the Asset Hub control adapter in `frame-migrations.ts`. The shipped `checks/total-issuance/index.ts` calculates the diagnostic difference and `checks/migration-health.ts` evaluates migration progress.

### Persistence

The monitor commits transitions and result frames through `src/db/state-repository.ts` and `outbox.ts`. The core records observations and incidents through `src/db/core-repository.ts`. The operations guide describes read-only inspection of both databases.

### Core governance and notifications

`src/core/service.ts` supervises monitor and executable sessions. `rules.ts` applies owner rules during receipt. `pause-plans.ts` checks current accounting evidence and `governance-attempts.ts` owns durable reservations and settlement. Notification delivery uses `notification-dispatcher.ts`, `actions.ts`, and the bounded runner in `scripts.ts`.

- Connect `src/governance/referenda.ts`, `proposals.ts` and `reconcile.ts` to verified runtime reads, the restricted signer and the executor. See [governance](implementation/08-governance.md).
- Verify the bundled adapters against the deployment destinations and include the Matrix device store in the release restore drill. See [notification delivery](implementation/09-notifications.md).

### Documentation and deployment

- `README.md`: document the first monitoring dry run.
- `deploy/Dockerfile`, `deploy/compose.yaml`, `deploy/agent-fellow.service`: service packaging and deployment with persistent data directories.
- `.github/workflows/ci.yml`: Biome and TypeScript checks via `bun run check`, correctness tests, and integration gates.

## Verification and performance acceptance

### Correctness tests

- `tests/monitor/replication.test.ts`: integrate pinned reconciliation with direct-child feed application, changed watch declarations, and fork recovery.
- `tests/monitor/recovery.test.ts`: duplicate heads, same-height and shorter forks, missing branch writes, reconnect to best head, restart and finality-driven undo pruning. The [runtime fork fixture](../tests/integration/layout.test.ts) checks durable coverage, migration state and decoded outcomes across a layout change.
- Exercise a slow evaluation that spans a few heads and then catches up in order. Exercise deadline expiry and buffer overflow separately. Verify that partial work produces no result and that overflow resumes at the latest best head from the durable checkpoint.
- `tests/runtime/migrations.test.ts`: installed-but-not-yet-migrated code, mixed encodings, startup mid-migration, missed completion events, force-cleared cursors, unknown phases, resumed full rebuild.
- `tests/core/actions.test.ts`: evaluated violations versus execution failures/deferral, stale-result rejection, deduplication, uncertain submissions, proxy failures.
- `tests/integration/chain.test.ts`: production monitor and core on a controlled fork. Compare pinned state with an independent read, then verify pre-finality delivery, correction, and restart. Validate the assembled service on the intended full node.
- `tests/integration/notifications.test.ts`: alert delivery before finality, branch-status updates after reorgs, delivery of pending alerts for orphaned blocks, and delivery retries across restart.

Use the Node-hosted Chopsticks fixture for pinned state and control best-head selection and finality independently. Run the service on Bun. Governance verification covers the service’s eligibility, deduplication, and reconciliation logic. Transaction submission is assumed to work.

### Benchmarks

Run the [benchmark scripts and package commands](implementation/10-integration-and-operations.md#benchmarks) on representative workloads.

Measure actual chain workloads plus synthetic large maps:

- Snapshot throughput, database size, WAL growth, peak RSS, and warm-start time.
- Per-transition fetch, decode, projection, settlement, and commit time separately.
- Number of changed entries versus recalculated contributions.
- Unrelated key updates, shared-input fan-out, migration rebuilds, and deletion churn.
- Time from receipt of a best-head event to the initial alert and from a best-head switch to the correction. On a representative sequence of blocks, include unchanged blocks and compare average end-to-end processing time per block with the chain’s average block interval.

Acceptance properties:

- Incremental values exactly match the independent full calculation.
- Average processing time per block is below the chain’s average block interval. Individual evaluations may span several intervals within their deadline.
- For a warm independent account sum, contribution work scales with the number of changed accounts as total cardinality grows.
- Storage and graph memory remain bounded by live state and active computations.
- No result is delivered before its checkpoint commit.
- Restart and missing history recover monitoring of the current best branch.
- A reorg restores the same invariant result as a clean calculation on the replacement best head. Observed violations remain in incident history with their source block hashes and updated branch status, and finality only advances the undo-retention boundary.
- Migration deferral never appears as a healthy accounting result.
- Runtime incompatibility cannot become a false issuance violation.

Set numerical latency and memory budgets from the chosen chain and deployment target during operational validation. Do not claim measured scalability before these benchmarks exist.
