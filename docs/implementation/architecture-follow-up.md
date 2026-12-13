# Architecture follow-up plan

Keep one monitor writer per chain and keep rule evaluation, signing, and delivery in the core. Build on the existing synchronous settlement and SQLite outbox. The work below addresses the recovery and policy boundaries identified in the review. [Architecture](../architecture.md) · [V1 acceptance criteria](../v1-implementation-plan.md#verification-and-performance-acceptance)

| Order | Work | Depends on |
| --- | --- | --- |
| 6 | [Measure core database growth](#6-measure-core-database-growth) | Independent. Any later compaction must preserve the receipt recovery and observation contracts. |

## 6. Measure core database growth

Each committed monitor evaluation can emit a result per check even when the outcome is unchanged. The core retains each receipt. Measure the contribution of observations, actions, attempts, and indexes before choosing a retention policy. [Monitor result emission](../../src/db/state-repository.ts) · [Core receipt storage](../../src/db/core-repository.ts)

1. **Measure a repeatable workload.** Use a disposable core database and a local replay with representative block cadence, check counts, outcomes, and notification and fork activity. Capture elapsed time, evaluated blocks, rows by outcome, rows in the action and attempt tables, and SQLite database and WAL bytes. Take comparable size samples after checkpointing the disposable copy. Report freelist space separately from live pages so reclaimed pages and file size are distinguishable.
2. **Measure cost at two history sizes.** Run receipt recording, fork correction, notification claims, operator status, and known-issue acknowledgment on small and large copies using the same workload. Record sample sizes, bytes and rows per evaluated block, and representative latency. Inspect query plans where timing changes materially. State the workload assumptions for any per-day estimate.
3. **Make the retention decision from the evidence.** Map rows that remain needed for replay comparison, recovery, incident opening and resolution, the latest result and pass, known-issue acknowledgment, delivered-alert correction, or unresolved governance. Include both database foreign keys and references embedded in payloads. If growth warrants compaction, propose the narrowest candidate set and a separate change with before-and-after checks and interruption tests. Establish how replay will distinguish duplicate IDs from conflicts before deleting any receipt payload.

**Acceptance.** Record measured growth rates and query costs with enough information to repeat the run. The report identifies the retention decision and the evidence dependencies any follow-on change must preserve.

## Final verification

1. Use the Bun and Node versions from [CI](../../.github/workflows/ci.yml). On a fresh checkout, run `bun install --frozen-lockfile` and `bun run generate:storage`.
2. Run the focused fixture after each change, then run `bun run check` and `bun run test`. Use loopback for local RPC and webhook fixtures. Run Chopsticks under Node and the monitor under Bun.
3. Exercise the combined service path with a monitored chain and an executable-only chain. Confirm normal restart and fork correction. Compare received observations, delivery records, and readiness against the fixture's independently selected best and finalized heads.
4. Verify RPC capabilities against the intended chain before documenting support. Use [Operations](../operations.md) for configuration and recovery instructions, [Architecture](../architecture.md) for durable contracts, and the [V1 plan](../v1-implementation-plan.md) for remaining work. Remove each completed item from the plan after its acceptance checks pass.
