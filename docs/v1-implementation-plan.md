# agent-fellow V1 implementation plan

## Scope and order

Reuse [synchronized full nodes](operations.md#use-existing-full-nodes) for deployment trials while qualifying cold starts and the [heavier watch sets](operations.md#deployment-verification). Measure sustained resource use with all five chains enabled. Use the intended deployment's nodes for detector calibration.

Governance work and governance-related invariant candidates are deferred pending the upstream releases and [deployment verification](operations.md#fellowship-pause-support). Keep signing disabled.

## 1. Qualify cold deployment and sustained capacity

- Repeat the [empty-volume import](operations.md#deployment-verification) twice on an isolated VM with more headroom. Record available and peak memory, swap, disk growth and elapsed time from Compose startup to the first committed monitor result. The shared guest ran out of memory during Asset Hub import.
- Measure all four watch sets under sustained busy traffic. Include repeated reconnects and report receipt age through backlog recovery.

**Done when** both cold starts reach a verified checkpoint and the selected continuous checks keep up without accumulating lag. Keep the combined reserve and delegation workloads in preflight until then.

## 2. Expand invariant coverage

The [check catalog](writing-invariants.md#polkadot-checks) records pinned results and fixture limits. Keep these live evidence gaps open.

| Runtime | Remaining qualification |
| --- | --- |
| Asset Hub | Verify both alias directions and any stale markers against nonempty finalized state. |
| Collectives | Measure the joint reserve watch through candidate turnover before continuous use. |
| Relay | Capture a finalized registration moving through a nonempty pending refund to payment. Reconcile payer totals at all three points. Exercise the scheduling checks across a live session change. |
| Coretime | Find positive unpaid Broker claims. Compare the native pot and independent totals before and after a partial payment. |

Continue in batches across the five runtimes. Prioritize uncovered state with an exact accounting or lifecycle relation. Recheck the intended runtime before selecting an uncovered pallet from the [inventory](invariant-coverage-inventory.md). For existing reads, verify the predicate covers the relevant lifecycle. Use replay or configuration assertions for behavior without durable state.

**Done per relation** when independent and incremental results agree, the relevant runtime and recovery cases pass, and continuous execution meets the capacity criteria below. Where the live sample is empty or required history is unavailable, retain the fixture and leave live verification open. Keep ambiguous relations diagnostic.

## 3. Calibrate detector notices

- Run the [Asset Hub transfer pilot](implementation/outstanding-event-notifications.md#before-enabling-live-delivery) in shadow mode. For each candidate minimum, compare daily volume, peak matches per block and examples of routine transfers across quiet and busy periods. Report gaps alongside the fully scanned intervals.
- Calibrate [native balance percentiles](operations.md#monitor-native-balance-outliers) per chain. Compare fitting and holdout periods using consecutive finalized account-state samples. Independently verify selected block deltas and measure coverage, cutoff availability, notice volume, and snapshot, recovery and storage costs against a run with the detector disabled.

**Done when** each detector's sample supports settings with expected review volume, coverage limits and workload cost. Keep delivery in shadow mode until the owner confirms the settings, provisional delivery and destination. Verify the first authorized notice against its source block.

## Verification and performance acceptance

- Compare incremental results with an independent full calculation on a pinned fixture. Cover valid state, violations, missing values and runtime defaults. Exercise relevant inserts, updates, deletes and phase transitions.
- Verify recovery around durable commits, including a replacement best head and a restart from the checkpoint.
- Verify [RPC capabilities](operations.md#verify-the-chain-adapter) and [storage layouts](operations.md#preflight-a-runtime-upgrade) on the intended chain. Confirm recovery after a reconnect agrees with pinned reads.
- Compare workloads with and without the new check. Record watched row counts, cold bootstrap time, peak memory, checkpoint size and typical and high-percentile evaluation times. Include bursts and recovery. Confirm the monitor keeps up with best heads before enabling continuous alerts.
- Run the [development checks and full suite](../README.md#development) with the [fork fixture setup](operations.md#fork-simulation).
