# Asset Hub transfer pilot

Use the [operator guide](../operations.md#monitor-large-dot-transfers) for configuration and the [architecture](../architecture.md#transfer-events-and-balance-outliers) for scan and receipt semantics.

The pilot uses a fixed native DOT amount per emitted transfer. An extrinsic can contain multiple transfers or fail before emitting one. State deltas also include fees, rewards and offsetting movements. The event vector identifies the actual parties and amount for each occurrence. The pilot excludes other asset instances and end-to-end XCM attribution.

The design draws on [OpenZeppelin Monitor](https://docs.openzeppelin.com/monitor/1.3.x) for independent matching and routing, [CloudEvents](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md) for event identity and [Quicknode](https://www.quicknode.com/docs/streams/reorg-handling) for branch updates. Thresholds depend on the owner's review capacity and observed Asset Hub traffic.

## Verification

The service integration fixture uses Chopsticks storage under Node.js, a Bun monitor, and independently driven best heads and finality. It checks a provisional notice at the exact threshold, a paired restore with a surviving outbox receipt, the offline fork correction, reinstatement, and recovery of a skipped transfer without another chat notice. It compares the recovered occurrence with an independent descriptor decode of the full event vector. [Service fixture](../../tests/integration/event-notifications.test.ts)

A read-only probe reused the existing Asset Hub node and verified genesis and the deployed `statemint` spec version `2007001`. It compared the monitor's live reader with exact-hash RPC at blocks `24349328` to `24349330`. Both explicit feed values matched the raw storage read. The first selected block used a hash-specific read. All three yielded the same transfer records through both paths.

The probe decoded all 2,048 finalized blocks from `24347265` through `24349312`, from 10:46:48 to 11:56:24 UTC on December 13, 2026. It found 5,002 `Balances.Transfer` events and zero unavailable reads in that sample. The largest was 69,215.6368394408 DOT.

| Candidate minimum | Matches in the sample | Peak in one block |
| --- | ---: | ---: |
| 1,000 DOT | 22 | 2 |
| 2,500 DOT | 12 | 2 |
| 5,000 DOT | 5 | 2 |
| 10,000 DOT | 4 | 2 |
| 100,000 DOT | 0 | 0 |
| 1,000,000 DOT | 0 | 0 |

## Before enabling live delivery

1. When the intended node retains an upgrade boundary, compare event indexes, parties and raw amounts against an independent full-vector scan across that boundary. The [local reader fixture](../../tests/chain/source.test.ts) exercises parent-runtime decoding. Record the retained range and unresolved gaps.
2. Collect a representative shadow sample on the intended node. Measure coverage lag, invariant evaluation latency, RPC volume, and SQLite growth against a disabled baseline. Compare candidate alert counts across quiet and busy periods and review the transfers that would fire. The read-only sample above covers about 70 minutes.
3. Have the owner choose the minimum and an existing review destination, and confirm provisional delivery. Verify the first live delivery against its source block.
