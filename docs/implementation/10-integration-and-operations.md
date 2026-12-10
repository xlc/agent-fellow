# 10. Integration, benchmarks, and deployment

Run the monitoring dry run on controlled Chopsticks state. Verify RPC and storage compatibility separately with read-only access to the intended full node. Use those runs to establish correctness, supported runtime and provider combinations, and operating budgets.

## Ownership and handoffs

- Own the shared integration harness, `tests/integration/chain.test.ts`, `benchmarks/`, `.github/workflows/ci.yml`, `deploy/Dockerfile`, `deploy/agent-fellow.service`, the service entry in `deploy/compose.yaml`, and `scripts/inspect-state.ts`. Document the first monitoring dry run in the README and the release, recovery, and measurement procedures in [Operations](../operations.md).
- Reuse the source fixtures and persistence fault cases in `tests/chain/` and `tests/db/persistence.test.ts`. Use the transition and receipt fault points from [06](06-monitor-orchestration.md) and the [core service restart fixture](../../tests/integration/chain.test.ts). [08](08-governance.md) supplies governance decision and reconciliation fixtures. [09](09-notifications.md) exercises delivery through the shared harness.

## Integration harness

The [CLI fork test](../../tests/integration/chain.test.ts) compares committed outcomes and cached rows with independent reads from the Node-hosted Chopsticks overlays. It covers provisional delivery, governance eligibility, fork correction, pruning below a surviving descendant, and restart. A separate CLI fixture disconnects the RPC socket after the first snapshot page and verifies the replacement branch against its two pinned account balances. The [runtime fork fixture](../../tests/integration/layout.test.ts) checks layout selection, migration deferral, rollback and atomic coverage against independent pinned rows.

### Required scenarios

| Scenario | Pass condition |
| --- | --- |
| Alert and fork | Begin from a healthy common finalized block. Select a violating best head and observe a provisional alert while finality stays at the baseline. Confirm that its checkpoint and monitor outbox committed before publication and the core receipt committed before ACK. Switch to a healthy sibling. Keep the observed violation in history with its original hash, deliver the branch-status update referencing the original alert, and compare the separate replacement outcome with the pinned reference. Extend the replacement branch, finalize an ancestor of its best head, and verify pruning preserves undo above the new boundary. |
| Slow evaluation and overflow | Hold one evaluation across several descendant heads within its deadline. Verify ordered catch-up and the original observation time. In separate cases, expire the run and overflow the head buffer. Verify that partial results never publish and overflow resumes at the latest pinned best head from the durable checkpoint. |
| Commit and replay | Interrupt generation activation before commit and after commit before publication. Reopen to the old checkpoint in the first case and the new one in the second, with matching raw state, undo, migration observations, and outbox. Interrupt after the core receipt commit and before ACK, then replay the same monitor message ID. Verify one receipt and one set of durable actions. Require reconciliation to the selected head before restoring readiness. |
| Action eligibility | Evaluate a matching Pause rule for a supported violation detected at a selected best head. Verify eligibility after a short same-branch delay and rejection of stale, orphaned, or replay-only evidence. End the dry run at that decision. Exercise deduplication and uncertain-submission reconciliation with local fixtures, and delivery and fork updates with deterministic transport. [Governance cases](08-governance.md#acceptance) · [Notification cases](09-notifications.md#remaining-verification) |

## CI and live verification

- Exercise the assembled service on the intended deployment node with its actual declared watch set. Record the expected genesis, node image and build, sampled block hashes, runtime identity, tested storage scopes, and behavior on feed gaps, reconnect, and unavailable state or history. Confirm the required RPCs and record pin limits, retention, and any optional capabilities the deployment uses. Rerun the [stock-node probe](../operations.md#verify-the-chain-adapter) when the deployment node or required RPC scopes change.
- Run credentialed provider checks separately against a designated test destination. Record which adapters initialized, delivered, and shut down under Bun, and exercise restart where the adapter persists a session. Use read-only checks against the intended governance runtime to establish action support. Keep credentials and unsanitized payloads out of captured evidence.

## Benchmarks

The [file-backed replication benchmark](../operations.md#measure-file-backed-replication) covers synthetic snapshots, complete and missing feeds, unchanged heads and sibling replacement. The [monitor restart benchmark](../operations.md#measure-monitor-restarts) measures cold, warm, catch-up and rebuild readiness with pending outbox replay. The [issuance benchmark](../operations.md#measure-incremental-accounting-work) covers incremental work and branch rebuilds. Reuse the service entry points and timing boundaries. Run synthetic workloads with recorded sizes and seeds, then measure a representative live watch set on the target deployment host.

| Script | Workloads and measurements |
| --- | --- |
| `benchmarks/replication.ts` | Repeat live measurements across deployment-host feed loss and buffer overflow. The [full Asset Hub sample](../operations.md#measure-the-live-asset-hub-monitor) covers normal operation and verifies the final account sum. |
| `benchmarks/restart.ts` | Repeat the restart workload at deployment scale. Compare memory and disk use on the deployment host with the [16,000-head retention run](../operations.md#measure-fixed-cardinality-retention). Measure provider delivery latency separately from monitor outbox replay. |

Repeat the [integrated alert and correction measurement](../operations.md#measure-provisional-alert-and-correction-delivery) on the intended provider destinations. Keep finality independent in the fork measurement. Report sample counts, latency distribution, delivery failures, and sustained lag with the tested chain and runtime, node build, service revision, host, workload size, changed rows, transport, and measurement window. Require average processing time per block to be below the average block interval. If the benchmark misses that target, fix the bot and repeat the measurement. Derive disk, memory, and latency budgets from those runs. Keep the [isolated feed timings](../operations.md#running-the-full-nodes) labeled with their measured scope.

## Deployment and recovery

Repeat the [backup and restore drill](../operations.md#back-up-and-restore-a-release) when selecting the production release and provider device. The Linux release image passed a stopped-writer restore with core, monitor and encrypted Matrix state, including delivery of the offline fork correction from the restored copy.

## Acceptance

- The standard checks and deterministic integration suites pass. The fork run proves commit-before-publication, alert delivery before finality, correction and replacement evaluation, safe pruning, restart replay, and the governance gate.
- Benchmarks reproduce from documented commands. Incremental and independent calculations agree, contribution counts follow changed entries and actual fan-out, and published budgets identify the workloads and delivery paths measured.
- Each deployment entry point starts with empty persistent storage, reaches readiness, shuts down cleanly, and restarts from its checkpoint. A restore drill and the read-only inspection procedure work against the retained data.
- Run the Chopsticks monitoring dry run through action eligibility. Verify committed outcomes, delivery to the test destination, fork updates, and recovery after restart or reconnect. On the intended full node, verify chain identity, compatible storage descriptors, watched coverage, and the read-only governance prerequisites. Record evidence for each claimed RPC, runtime, and adapter. Transaction submission is assumed to work.

See the [V1 verification and performance acceptance criteria](../v1-implementation-plan.md#verification-and-performance-acceptance) and [Operations](../operations.md).
