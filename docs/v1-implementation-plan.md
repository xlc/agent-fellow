# agent-fellow V1 implementation plan

## Scope and order

Keep the starter on a synchronized node while qualifying the [heavier watch sets](operations.md#deployment-verification). Use the same node for transfer calibration.

All governance work is deferred until the upstream changes are released. This includes governance-related invariant candidates. Keep signing disabled. Documentation maintenance is outside this plan.

## 1. Verify deployment capacity and recovery

- Repeat the [empty-volume import](operations.md#deployment-verification) twice on an isolated VM with more headroom. Record available and peak memory, swap, disk growth and elapsed time from Compose startup to the first committed monitor result. The shared guest ran out of memory during Asset Hub import.
- Measure sustained busy traffic for all four watch sets. Include repeated reconnects and report receipt age through backlog recovery. The short samples establish restart and paired restore behavior but cannot establish peak capacity.

**Done when** both cold starts reach a verified checkpoint and the selected continuous checks keep up without accumulating lag. Keep the combined reserve and delegation workloads in preflight until then.

## 2. Expand invariant coverage

Pair checks that still need live evidence with the first new candidates on each chain. Use the [pallet inventory](invariant-coverage-inventory.md) to select subsequent candidates and the [qualification procedure](writing-invariants.md) for each relation.

| Runtime | First work | Evidence needed |
| --- | --- | --- |
| Asset Hub | Trace alias reservation, removal and reuse in `AliasAccounts`. Identify when both account-to-alias and alias-to-account entries must exist. | A missing or wrong counterpart is detected in both directions. Legitimate reservation and reuse pass. |
| Collectives | Trace collator candidate deposit payment and release. Determine whether the deposits share native reserves with Proxy and Multisig. | Where the obligations are disjoint, a shared payer with insufficient joint backing fails even when each individual amount fits. A valid refund clears the obligation. |
| Relay | Verify the transition from active registration to pending refund and then payment with a nonempty finalized sample. Next trace parachain scheduling and inclusion across session changes. | Each deposit counts once until release. Fixtures distinguish valid timeout and reassignment from missing session data. |
| People | Repeat the full Identity deposit preflight on a node that can serve the account scan. Trace username funding through grant, expiry and refund. | The full scan agrees with independent payer totals. Include username obligations only where the payer and amount are established. |
| Coretime | Find a finalized block with positive unpaid Broker claims. Compare the pot and claim totals before and after payment, then exercise sale and renewal boundaries. | The check agrees with the independent calculation through partial payment and excludes history still awaiting revenue. |

Continue in batches across the five runtimes. Prioritize uncovered state with an exact accounting or lifecycle relation. Recheck the intended runtime before selecting an uncovered pallet from the inventory. For existing reads, verify the predicate covers the relevant lifecycle. Use replay or configuration assertions for behavior without durable state.

**Done per relation** when independent and incremental results agree, the relevant runtime and recovery cases pass, and continuous execution meets the capacity criteria below. Where the live sample is empty or required history is unavailable, retain the fixture and leave live verification open. Keep ambiguous relations diagnostic.

## 3. Detect exceptional balance changes from an empty database

Follow the [state-only detector plan](statistical-outlier-monitor-plan.md). Select one condition justified by observable state and a runtime rule or owner policy. Define its earliest evaluation point and calculate expected results for paired permitted and violating fixtures before implementing it. Reuse the account watch, checkpoint transaction and notification receipt path.

**Done when** the first covered checkpoint or consecutive transition produces the expected result without training history or event reads. Missing inputs must yield an unavailable outcome. Verify that a restart preserves the finding and a fork corrects or reinstates the same occurrence.

## 4. Calibrate Asset Hub transfer notices

Run the [transfer pilot](implementation/outstanding-event-notifications.md#before-enabling-live-delivery) in shadow mode. For each candidate minimum, compare daily volume, peak matches per block and examples of routine transfers across quiet and busy periods. Separate intervals with missing coverage from fully scanned intervals.

**Done when** the sample supports a threshold recommendation with expected review volume, coverage limits and workload cost. Keep delivery in shadow mode until the owner confirms the threshold, provisional delivery and destination. Verify the first authorized notice against its source block.

## Verification and performance acceptance

- Compare incremental results with an independent full calculation on a pinned fixture. Cover valid state, violations, missing values and runtime defaults. Exercise relevant inserts, updates, deletes and phase transitions.
- Verify recovery around durable commits, including a replacement best head and a restart from the checkpoint.
- Verify [RPC capabilities](operations.md#verify-the-chain-adapter) and [storage layouts](operations.md#preflight-a-runtime-upgrade) on the intended chain. Confirm recovery after a reconnect agrees with pinned reads.
- Compare workloads with and without the new check. Record watched row counts, cold bootstrap time, peak memory, checkpoint size and typical and high-percentile evaluation times. Include bursts and recovery. Confirm the monitor keeps up with best heads before enabling continuous alerts.
- Run the [development checks and full suite](../README.md#development) with the [fork fixture setup](operations.md#fork-simulation).
