# 10. Integration, benchmarks, and deployment

Run the monitoring dry run on controlled Chopsticks state. Verify RPC and storage compatibility separately with read-only access to the intended full node. Use those runs to establish correctness, supported runtime and provider combinations, and operating budgets.

## Ownership and handoffs

- Own the shared integration harness, `tests/integration/chain.test.ts`, `benchmarks/`, `.github/workflows/ci.yml`, `deploy/Dockerfile`, `deploy/agent-fellow.service`, the service entry in `deploy/compose.yaml`, and `scripts/inspect-state.ts`. Document the first monitoring dry run in the README and the release, recovery, and measurement procedures in [Operations](../operations.md).
- Reuse the source fixtures and persistence fault cases in `tests/chain/` and `tests/db/persistence.test.ts`. Use the transition and receipt fault points from [06](06-monitor-orchestration.md) and [07](07-core-incidents-and-scripts.md). [08](08-governance.md) supplies governance decision and reconciliation fixtures. [09](09-notifications.md) exercises delivery through the shared harness.

## Integration harness

The [CLI fork test](../../tests/integration/chain.test.ts) compares committed outcomes and cached rows with independent reads from the Node-hosted Chopsticks overlays. It covers provisional delivery, governance eligibility, fork correction, pruning below a surviving descendant, and restart. Extend the independent reference to migration fixtures and assert the selected layout and outcome before comparing evaluated values.

### Required scenarios

| Scenario | Pass condition |
| --- | --- |
| Alert and fork | Begin from a healthy common finalized block. Select a violating best head and observe a provisional alert while finality stays at the baseline. Confirm that its checkpoint and monitor outbox committed before publication and the core receipt committed before ACK. Switch to a healthy sibling. Keep the observed violation in history with its original hash, deliver the branch-status update referencing the original alert, and compare the separate replacement outcome with the pinned reference. Extend the replacement branch, finalize an ancestor of its best head, and verify pruning preserves undo above the new boundary. |
| Missing coverage and layout changes | Drop feed coverage for the replacement branch and verify reconciliation against its pinned state, including additions and deletions. Use a separate fork across a runtime layout change to verify branch selection before decoding and the expected deferral or unsupported outcome where applicable. Keep shorter-fork and incomplete-read permutations in the monitor suite. |
| Slow evaluation and overflow | Hold one evaluation across several descendant heads within its deadline. Verify ordered catch-up and the original observation time. In separate cases, expire the run and overflow the head buffer. Verify that partial results never publish and overflow resumes at the latest pinned best head from the durable checkpoint. |
| Commit and replay | Interrupt generation activation before commit and after commit before publication. Reopen to the old checkpoint in the first case and the new one in the second, with matching raw state, undo, migration observations, and outbox. Interrupt after the core receipt commit and before ACK, then replay the same monitor message ID. Verify one receipt and one set of durable actions. Require reconciliation to the selected head before restoring readiness. |
| Action eligibility | Evaluate a matching Pause rule for a supported violation detected at a selected best head. Verify eligibility after a short same-branch delay and rejection of stale, orphaned, or replay-only evidence. End the dry run at that decision. Exercise deduplication and uncertain-submission reconciliation with local fixtures, and delivery and fork updates with deterministic transport. [Governance cases](08-governance.md#acceptance) · [Notification cases](09-notifications.md#acceptance) |

## CI and live verification

- Exercise the assembled service on the intended deployment node with its actual declared watch set. Record the expected genesis, node image and build, sampled block hashes, runtime identity, tested storage scopes, and behavior on feed gaps, reconnect, and unavailable state or history. Confirm the required RPCs and record pin limits, retention, and any optional capabilities the deployment uses. Rerun the [stock-node probe](../operations.md#verify-the-chain-adapter) when the deployment node or required RPC scopes change.
- Run credentialed provider checks separately against a designated test destination. Record which adapters initialized, delivered, and shut down under Bun, and exercise restart where the adapter persists a session. Use read-only checks against the intended governance runtime to establish action support. Keep credentials and unsanitized payloads out of captured evidence.

## Benchmarks

Add repeatable package commands for these three scripts. Reuse the service entry points and timing boundaries. Run synthetic workloads with recorded sizes and seeds, then measure a representative live watch set on the target deployment host.

| Script | Workloads and measurements |
| --- | --- |
| `benchmarks/issuance.ts` | Measure cold initialization and contribution counts for K changed accounts as total cardinality N grows. Exercise unrelated writes, shared-input fan-out, deletion churn, and a migration rebuild. Check incremental values against independent full calculations outside the timed path. Verify that independent updates perform work proportional to K and that shared changes touch the affected dependents. |
| `benchmarks/replication.ts` | Measure snapshot throughput, complete feed application, missing-feed recovery, and branch replacement. Report fetch, decode, projection, settlement, and commit times, and end-to-end processing time per block over a representative sequence including unchanged blocks. Compare its mean with the mean observed block interval over the same sequence. Check recovered state against independent pinned reads. |
| `benchmarks/restart.ts` | Measure warm restore, graph rebuild, catch-up, and time to readiness from an existing checkpoint. Include restart with pending delivery and generation rebuild under representative load. Record peak RSS and database and WAL sizes during steady operation, rebuild, and cleanup. Verify that cached state and graph memory stabilize for a fixed live watch set. Report durable history growth separately. |

Measure integrated alert latency from receipt of the best-head event to the successful delivery receipt. Measure correction latency from receipt of the branch-switch event to the corrective delivery receipt. Keep finality independent in the fork measurement. Report sample counts, latency distribution, delivery failures, and sustained lag with the tested chain and runtime, node build, service revision, host, workload size, changed rows, transport, and measurement window. Require average processing time per block to be below the average block interval. If the benchmark misses that target, fix the bot and repeat the measurement. Derive disk, memory, and latency budgets from those runs. Keep the [isolated feed timings](../operations.md#running-the-full-nodes) labeled with their measured scope.

## Deployment and recovery

1. Run the same CLI and configuration contract under Compose and systemd. Package the tested Bun version, runtime dependencies, and both checked-in migration sets in the release. Run as a dedicated unprivileged user with writable persistent data and read-only application files. Keep core, monitor, and notifier state on persistent storage. Keep restricted proxy credentials in the core and pass only explicitly allowed environment variables to checks and notifiers. Attach Compose to the existing `agent-fellow-rpc` network and keep RPC ports private. For systemd, use an endpoint reachable over the operator's trusted network.
2. Let the core and each monitor apply their own migrations before opening their writer loops. Use one service instance per data directory. On SIGTERM, let core stop dispatch, drain or cancel local work, and stop and reap its monitors. Give the service manager enough time for that bounded shutdown before forced termination. Keep committed unacknowledged work replayable.
3. Expose startup, readiness, and failure through existing service status and logs. Document how to distinguish a healthy node, a live child, and a synchronized monitor. Use the currently applied hash and transition sequence to correlate a result with the exact ready checkpoint. Describe what operators see while catching up or when a result is stale, deferred, unsupported, or an execution error. Readiness and action eligibility follow [07](07-core-incidents-and-scripts.md#startup-supervision-and-durable-receipt).
4. Exercise the [read-only inspection procedure](../operations.md#inspect-persisted-state) in the deployment restore drill. Use the existing provenance interface for bounded dependency diagnostics where an in-memory graph is available.
5. Document upgrade and rollback with persistent SQLite data. Budget for the active and incoming generations and WAL. Stop writers before taking a consistent backup of core, monitor, and notifier data. Test upgrade and restoration with a compatible release and configuration. Start restored data in dry-run mode with outbound notification delivery isolated. Reconcile to the current branch and check provider and chain records for attempts that may have progressed since the backup before reconnecting live destinations or allowing signing. Document recovery for interrupted imports, failed migrations, and missing node history using the existing restart and rebuild paths.
6. Document the units, defaults, and accepted ranges for connection and delivery retries, snapshot batching and fetch concurrency, evaluation deadlines, head buffer capacity, diagnostic retention, action freshness, and migration deadlines.

## Acceptance

- The standard checks and deterministic integration suites pass. The fork run proves commit-before-publication, alert delivery before finality, correction and replacement evaluation, safe pruning, restart replay, and the governance gate.
- Benchmarks reproduce from documented commands. Incremental and independent calculations agree, contribution counts follow changed entries and actual fan-out, and published budgets identify the workloads and delivery paths measured.
- Each deployment entry point starts with empty persistent storage, reaches readiness, shuts down cleanly, and restarts from its checkpoint. A restore drill and the read-only inspection procedure work against the retained data.
- Run the Chopsticks monitoring dry run through action eligibility. Verify committed outcomes, delivery to the test destination, fork updates, and recovery after restart or reconnect. On the intended full node, verify chain identity, compatible storage descriptors, watched coverage, and the read-only governance prerequisites. Record evidence for each claimed RPC, runtime, and adapter. Transaction submission is assumed to work.

See the [V1 verification and performance acceptance criteria](../v1-implementation-plan.md#verification-and-performance-acceptance) and [Operations](../operations.md).
