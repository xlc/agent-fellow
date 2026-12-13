# Architecture follow-up plan

Keep one monitor writer per chain and keep rule evaluation, signing, and delivery in the core. Build on the existing synchronous settlement and SQLite outbox. The work below addresses the recovery and policy boundaries identified in the review. [Architecture](../architecture.md) · [V1 acceptance criteria](../v1-implementation-plan.md#verification-and-performance-acceptance)

| Order | Work | Depends on |
| --- | --- | --- |
| 2 | [Scope alert history to the provider](#2-scope-alert-history-to-the-provider) | Independent |
| 3 | [Reject ineligible Pause rule sources](#3-reject-ineligible-pause-rule-sources) | Independent |
| 4 | [Give executable checks a head and pin session](#4-give-executable-checks-a-head-and-pin-session) | Independent |
| 5 | [Separate core observations from monitor frames](#5-separate-core-observations-from-monitor-frames) | Use the existing receipt recovery contract |
| 6 | [Measure core database growth](#6-measure-core-database-growth) | Independent. Any later compaction must preserve the receipt recovery and observation contracts. |

## 2. Scope alert history to the provider

The `once` or interval decision can currently use a delivery from another provider when the route ID and destination string are reused. Provider identity is already stored on each delivery. [Alert history and enqueueing](../../src/core/alerts.ts) · [Action schema](../../src/db/core-schema.ts)

1. **Capture the regression.** Deliver an alert on provider A, retain the active incident, and rebind the same route and destination to provider B. Require an initial alert on B. Cover both the `once` policy and an interval policy with an outstanding attempt on A.
2. **Filter before aggregating history.** Pass the configured provider ID into `nextAlert` and match it against the action's stored provider ID. Keep the indexed range over incident, route ID, destination, and severity. The provider predicate applies to all three aggregates, including the busy flag and last completed attempt. Keep the evidence-based key because each observation applies alert effects at most once, even when configuration changes before receipt replay. This uses the existing data and index.
3. **Verify the original delivery lifecycle.** Check that the same provider still honors `once` and interval history after restart. Retry or reconcile a pending send on A after rebinding. Orphan an alert delivered on A and verify the correction uses A and its original destination. Replaying the old receipt creates no new delivery. A new observation on B gets an initial alert and then follows B's repeat history. [Notification integration tests](../../tests/integration/notifications.test.ts)

**Acceptance.** Provider B receives the first alert for the active incident even when the destination string is unchanged. Queued work and corrections retain the provider that owns the original delivery.

## 3. Reject ineligible Pause rule sources

Config validation checks that the source ID exists. The planner can act only on an evaluated accounting monitor invariant. [Config validation](../../src/config.ts) · [Pause planning](../../src/core/pause-plans.ts)

1. **Use the expanded config.** Keep the existing check ID validation for all rules. For a Pause action, look up the ID in the source chain's configured invariants after shared invariant groups have been expanded. Reuse the same category predicate in validation and runtime planning if needed to keep their definitions aligned.
2. **Validate Pause sources before target permissions.** Require a configured monitor invariant in the `accounting` category. Report the offending rule and Pause action for executable, general, or migration-health sources. Apply the source check before the dry-run shortcut. Preserve the current target permission, proxy, and signer rules for each mode.
3. **Keep runtime authorization.** Continue rechecking the currently evaluated result, its runtime branch, readiness, freshness, and target permissions at the existing governance boundaries. Verify that the Asset Hub issuance signing restriction and the live adapter blocker continue to apply. [Governance prerequisites](08-governance.md#blocked-live-pause-adapter)
4. **Cover valid and invalid configurations.** Add diagnostic snapshots for each rejected source category. Verify a shared accounting invariant can be a Pause source, executable checks can still notify, and the checked-in example validates. [Config tests](../../tests/config.test.ts)

**Acceptance.** Invalid Pause sources fail at startup with a specific field. Eligible accounting sources still pass configuration and must independently satisfy the existing runtime and signing gates.

## 4. Give executable checks a head and pin session

The scheduler uses chain identity, heads, ancestry, and a retained block while the executable runs. Its current startup also requires wildcard storage and runtime metadata RPCs. [Executable scheduler](../../src/core/scheduled-checks.ts) · [Chain client](../../src/chain/client.ts)

1. **Define the smaller chain contract.** Expose genesis, best and finalized heads, historical headers, and a pin callback with a block reference and cancellation signal. Reuse the current best, finalized, and head-gap event shapes. Keep storage reads, runtime metadata, and storage-gap events on the monitor contract.
2. **Share the chain lifecycle.** Use one internal implementation for genesis verification, follow events, historical header validation, deadlines, pin ownership, and disconnect handling. Move the historical and pinned header agreement probe into common startup. Only the monitor opener subscribes to wildcard storage, before it follows heads, then probes storage and runtime metadata on the verified pin. Choose the opener at the call site without exposing a config flag.
3. **Update the consumers.** Use the head-only opener for the executable session and its persisted evidence recovery. Probe the narrower contract for executable-only preflight and the full contract for a monitored chain, with role-specific diagnostics. Place the shared ancestry helper with chain code and leave monitor rollback planning in the monitor.
4. **Test the capability boundary.** Have the fixture reject storage subscription, storage reads, and metadata methods. Verify executable-only preflight and scheduling work, and assert none of those RPCs were requested. Verify the script receives the selected hash, keeps its pin through execution, and can correct the result after a fork and restart. Exercise identity mismatch, inconsistent headers, cancellation, and monitor failure when wildcard storage is unavailable. [Chain source tests](../../tests/chain/source.test.ts) · [Executable observation tests](../../tests/core/script-observations.test.ts) · [Operator preflight tests](../../tests/integration/operator.test.ts)

**Acceptance.** Executable checks and their preflight can run with the supported head and header methods. Reactive monitors still subscribe to the full node's storage-change feed. Both paths use the same pin accounting and bounded retry behavior.

## 5. Separate core observations from monitor frames

Executable results currently have the monitor's `ResultFrame` type with null runtime and branch. The wire schema requires both fields for an evaluated monitor result. Core behavior then depends on nullable `script_state` checks spread across queries. [Monitor protocol](../../src/core/protocol.ts) · [Executable ingestion](../../src/core/script-observations.ts) · [Observation schema](../../src/db/core-schema.ts)

| Input | Durable behavior to preserve |
| --- | --- |
| Monitor result or correction | Apply incident and action effects in the receipt transaction. ACK every accepted receipt, including an identical replay. |
| Executable completion | Record the pending observation at its pinned hash. Apply incident and alert effects after branch classification. |
| First classification on an orphaned branch | Preserve the original observation and any eligible initial alert as orphaned evidence. Record the correction in the same transaction. |
| Executable result awaiting a branch recheck | Hold dispatch for its evidence as today. Apply a correction if the block was orphaned, with no second application of the original result. |

1. **Type the existing storage boundary.** Introduce a core-owned result and correction type with explicit monitor and executable origins for policy. Derive origin from the existing `script_state` column when reading records. Keep the observation table, IDs, check ordering, and JSON paths used by queries. Retain runtime and branch identity for monitor results. Give executable results an outcome and branch classification state of their own.
2. **Translate at ingress.** Convert a validated monitor frame into its core record before computing policy. Have executable scheduling construct a core record directly. Use the same stored form for replay comparison and keep a strict payload conflict check. If wire-only envelope fields are removed from stored JSON, normalize existing rows in one migration so a pending monitor frame compares equal after upgrade. Keep the wire schema and its version in the transport layer.
3. **Consolidate transaction effects.** Give the core one synchronous path for applying incident and alert effects for an accepted result and one correction path. Use them for monitor receipts and executable classification inside the corresponding transaction. Apply Pause logic only to monitor evidence. Retain all existing incident, acknowledgment, freshness, retry, and uncertain-send behavior. Keep queries with different visibility semantics, such as operator status and delivery eligibility, independently readable.
4. **Update readers and verify persisted behavior.** Trace action dispatch, incidents, chat, operator status, `inspect-state`, and recovery queries against the core shape. Check duplicate replay, conflicting payload, restart with a pending executable, restart during recheck, forked pass and violation, suppression and acknowledgment, and the governance exclusion. Verify database reopen preserves IDs and foreign keys. Compare operator and delivery output with the existing fixtures. [Incident tests](../../tests/core/incidents.test.ts) · [Executable observation tests](../../tests/core/script-observations.test.ts) · [Operator status tests](../../tests/integration/operator.test.ts)

**Acceptance.** Evaluated executable observations enter through a valid core contract. Monitor transport validation stays strict. A receipt or reclassification applies incident and delivery effects once, with the same behavior after restart and a fork.

## 6. Measure core database growth

Each committed monitor evaluation can emit a result per check even when the outcome is unchanged. The core retains each receipt. Measure the contribution of observations, actions, attempts, and indexes before choosing a retention policy. [Monitor result emission](../../src/db/state-repository.ts) · [Core receipt storage](../../src/db/core-repository.ts)

1. **Measure a repeatable workload.** Use a disposable core database and a local replay with representative block cadence, check counts, outcomes, and notification and fork activity. Capture elapsed time, evaluated blocks, rows by outcome, rows in the action and attempt tables, and SQLite database and WAL bytes. Take comparable size samples after checkpointing the disposable copy. Report freelist space separately from live pages so reclaimed pages and file size are distinguishable.
2. **Measure cost at two history sizes.** Run receipt recording, fork correction, notification claims, operator status, and known-issue acknowledgment on small and large copies using the same workload. Record sample sizes, bytes and rows per evaluated block, and representative latency. Inspect query plans where timing changes materially. State the workload assumptions for any per-day estimate.
3. **Make the retention decision from the evidence.** Map rows that remain needed for replay comparison, recovery, incident opening and resolution, the latest result and pass, known-issue acknowledgment, delivered-alert correction, or unresolved governance. Include both database foreign keys and references embedded in payloads. If growth warrants compaction, propose the narrowest candidate set and a separate change with before-and-after checks and interruption tests. Establish how replay will distinguish duplicate IDs from conflicts before deleting any receipt payload.

**Acceptance.** Record measured growth rates and query costs with enough information to repeat the run. The report identifies the retention decision and the evidence dependencies any follow-on change must preserve.

## Final verification

1. Use the Bun and Node versions from [CI](../../.github/workflows/ci.yml). On a fresh checkout, run `bun install --frozen-lockfile` and `bun run generate:storage`.
2. Run the focused fixture after each change, then run `bun run check` and `bun run test`. Use loopback for local RPC and webhook fixtures. Run Chopsticks under Node and the monitor under Bun.
3. Exercise the combined service path with a monitored chain and an executable-only chain. Confirm normal restart, fork correction, provider rebind, and rejection of an executable Pause source. Compare received observations, delivery records, and readiness against the fixture's independently selected best and finalized heads.
4. Verify RPC capabilities against the intended chain before documenting support. Use [Operations](../operations.md) for configuration and recovery instructions, [Architecture](../architecture.md) for durable contracts, and the [V1 plan](../v1-implementation-plan.md) for remaining work. Remove each completed item from the plan after its acceptance checks pass.
