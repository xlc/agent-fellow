# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

## Implementation sequence

| Work | Order and dependencies |
| --- | --- |
| [02. Chain access follow-ups](implementation/02-chain-access.md) | Verify remaining failure paths and complete pinned reads after feed gaps. |
| [05. Runtime and invariants](implementation/05-runtime-and-invariants.md) | Use pinned chain data and the reactive SDK. Verify the first Asset Hub profile. |
| [06. Monitor orchestration](implementation/06-monitor-orchestration.md) | Use the chain source, repository, and reactive SDK with the runtime runner from 05. Exercise orchestration with fixtures while the profile is developed. |
| [07. Core, incidents, and scripts](implementation/07-core-incidents-and-scripts.md) | Build receipt and supervision against a fake monitor, then connect the production monitor from 06. |
| [08. Governance](implementation/08-governance.md) | Verify the intended runtime and build against the core action contract from 07. |
| [09. Notifications](implementation/09-notifications.md) | Verify adapters and build against the executable and action contracts from 07. |
| [10. Integration and operations](implementation/10-integration-and-operations.md) | Exercise the assembled service in a Chopsticks monitoring dry run and verify the intended full node with read-only checks. Run benchmarks and validate deployment and recovery. |

## Files and main implementation responsibilities

Paths below are relative to the repository root.

### State monitor

- `src/monitor/index.ts`: public monitor and invariant SDK exports.
- `src/monitor/main.ts`: monitor subprocess entry point.
- `src/monitor/monitor.ts`: `start()`, `stop()`, `status()`, result delivery.
- `src/monitor/synchronizer.ts`: `restore()`, `syncToLatest()`, `recover()`, a bounded head buffer, common-ancestor discovery, rollback, and replay.
- `src/monitor/snapshot.ts`: `downloadGeneration()`, `restoreGeneration()`, `activateGeneration()`.
- `src/monitor/transition.ts`: atomic computation/commit orchestration and failure recovery.

### Runtime and invariant lifecycle

- `src/runtime/context.ts`: `resolveContext()`, observable version/layout inputs.
- `src/runtime/registry.ts`: supported runtime/profile selection.
- `src/runtime/metadata.ts`: resolve metadata for runtime selection from pinned reads or the durable repository, using the chain codec cache.
- `src/runtime/migrations.ts`: normalized phases, completion predicates, observation bookkeeping.
- `src/runtime/frame-migrations.ts`: adapter for supported deployed FRAME migration interfaces.
- `src/invariants/definition.ts`: `defineInvariant()`, outcome/selection types.
- `src/invariants/runner.ts`: `selectBranch()`, `buildBranch()`, `evaluate()`, `disposeBranch()`.
- `checks/total-issuance/index.ts`: storage-layout and migration-phase selection.
- `checks/total-issuance/profiles.ts`: supported storage descriptors and accounting rules.
- `checks/total-issuance/legacy.ts`, `current.ts`: supported stable formulas.
- `checks/total-issuance/transitions.ts`: reviewed formulas for known migrations, when available.
- `checks/migration-health.ts`: migration failure and progress checks.
- `checks/example-executable.ts`: one-shot JSON contract example.

### Persistence

- `src/db/core-schema.ts`: core Drizzle tables.
- `src/db/core-repository.ts`: result deduplication, incidents, actions, votes, and notification records.
- `drizzle.core.config.ts`, `drizzle/core/`: reviewed core migration configuration, SQL, and generated metadata.

### Core, governance, and notifications

- `src/core/service.ts`: `startService()`, `handleResult()`, health/freshness management.
- `src/core/supervisor.ts`: `startMonitor()`, `restartMonitor()`, shutdown/backoff.
- `src/core/scripts.ts`: `runCheck()`, `runNotification()`.
- `src/core/rules.ts`: `evaluateRules()`, `checkActionEligibility()`.
- `src/core/incidents.ts`: `openOrUpdate()`, `resolveOnPass()`.
- `src/core/actions.ts`: dispatch, deduplication, reconciliation, retry handling.
- `src/governance/proposals.ts`: approved call construction and preimage handling.
- `src/governance/referenda.ts`: matching, submission, current status.
- `src/governance/executor.ts`: proxy validation, vote execution, inner-result checks.
- `src/governance/signer.ts`: protected key loading, serialized submissions, nonce management.
- `src/notifications/chat.ts`: configured Chat SDK adapters and formatting.
- `src/notifications/state.ts`: durable notifier state adapter.
- `scripts/notify.ts`: replaceable notification executable.
- `scripts/inspect-state.ts`: inspect checkpoint, raw entries, check status, and dependency diagnostics.

### Documentation and deployment

- `README.md`: document the first monitoring dry run.
- `deploy/Dockerfile`, `deploy/compose.yaml`, `deploy/agent-fellow.service`: service packaging and deployment with persistent data directories.
- `.github/workflows/ci.yml`: Biome and TypeScript checks via `bun run check`, correctness tests, and integration gates.

## Verification and performance acceptance

### Correctness tests

- `tests/monitor/replication.test.ts`: complete watched coverage, new prefix members, deletions, exact child keys, and complete pinned prefix reads after a gap.
- `tests/monitor/recovery.test.ts`: duplicate heads, same-height and shorter forks, missing branch writes, reconnect to best head, rollback across a runtime change, restart, and finality-driven undo pruning.
- Exercise a slow evaluation that spans a few heads and then catches up in order. Exercise deadline expiry and buffer overflow separately. Verify that partial work produces no result and that overflow resumes at the latest best head from the durable checkpoint.
- `tests/runtime/migrations.test.ts`: installed-but-not-yet-migrated code, mixed encodings, startup mid-migration, missed completion events, force-cleared cursors, unknown phases, resumed full rebuild.
- `tests/core/actions.test.ts`: evaluated violations versus execution failures/deferral, stale-result rejection, deduplication, uncertain submissions, proxy failures.
- `tests/integration/chain.test.ts`: production monitor and core on a controlled fork. Compare pinned state with an independent read, then verify pre-finality delivery, correction, and restart. Validate the assembled service on the intended full node.
- `tests/integration/notifications.test.ts`: alert delivery before finality, branch-status updates after reorgs, delivery of pending alerts for orphaned blocks, and delivery retries across restart.

Use the Node-hosted Chopsticks fixture for pinned state and control best-head selection and finality independently. Run the service on Bun. Governance verification covers the service’s eligibility, deduplication, and reconciliation logic. Transaction submission is assumed to work.

### Benchmarks

Add the [benchmark scripts and package commands](implementation/10-integration-and-operations.md#benchmarks).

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
