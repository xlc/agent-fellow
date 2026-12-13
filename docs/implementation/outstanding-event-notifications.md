# Outstanding event notifications pilot

Agent Fellow can scan native DOT transfer events on Polkadot Asset Hub and deliver provisional notices, orphan corrections, and reinstatements through its existing notification queue. Recovered events appear in operator history. The first successful scan fixes the threshold used for that block. Paired restore preserves scan and delivery state. [Configuration and recovery](../operations.md#monitor-large-dot-transfers) · [Research findings](../outstanding-event-notifications-research.md)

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

1. Use the existing trial and Asset Hub node to collect a representative shadow sample. Measure coverage lag, invariant evaluation latency, RPC volume, and SQLite growth against a disabled baseline. Compare candidate alert counts across quiet and busy periods and review the transfers that would fire. The read-only sample above covers about 70 minutes.
2. Have the owner choose the minimum and an existing review destination, and confirm provisional delivery. Verify the first live delivery against its source block. To pause initial delivery, remove `notificationId` and keep the detector in shadow mode. [Operator instructions](../operations.md#monitor-large-dot-transfers)
