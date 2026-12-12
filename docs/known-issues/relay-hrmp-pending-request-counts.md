# Relay HRMP pending request counters are overstated

Verified on 11 December 2026 at finalized Relay block **34,260,225** (`0x5a2bc48cfdf43a7013d6d58854c429485535a7841897ce0b2a07dd0c155e8aac`, runtime spec version `2007000`). Invariant `hrmp-open-requests`.

A recount of all 52 `Hrmp.HrmpOpenChannelRequests` rows disagreed with four of the 10 `Hrmp.HrmpOpenChannelRequestCount` entries. The runtime expects the counter to equal the number of pending requests from that sender. Each affected sender was below the outbound limit at the sampled block. [HRMP storage consistency check](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/polkadot/runtime/parachains/src/hrmp.rs#L1865-L1888)

## Root cause and current status

**The counters are still wrong, but the observed creation path is patched.** Recounts at Relay blocks 25,000,000, 28,490,000 and 30,000,000 matched all four stored counters. Later, requests `(2008, 2004)`, `(2025, 2004)`, `(2000, 2101)` and `(2092, 2101)` disappeared as recipients 2004 and 2101 offboarded, without decrementing the surviving senders' counters. The first sampled removal was at block 32,492,253 and the second at 32,655,337, both under runtime `2003002`. The older cleanup code removed request rows but left those sender counters untouched. The [deployed cleanup now decrements the counter for each surviving sender](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/polkadot/runtime/parachains/src/hrmp.rs#L982-L1025).

At finalized block 34,266,641 (runtime `2007001`), the four counts were still 12, 2, 1 and 17, each one above the matching request count. A code fix did not repair the stored counters. No current path reproducing this offboarding bug was found.

## Remediation status

State reconciliation required for the four counters. The offboarding code is fixed; migration design is deferred.

## Evidence

These are the four senders with mismatched counters. The pending recipient lists cover every request for those senders. The outbound limit was 128 open plus pending channels.

| Sender para ID | Recorded pending | Actual pending | Confirmed pending recipients | Unconfirmed pending recipients | Open outbound recipients |
| ---: | ---: | ---: | --- | --- | --- |
| 2000 | 12 | 11 | None | 2031, 2040, 2043, 2046, 2086, 2094, 3338, 3344, 3345, 3369, 3388 | 1000, 1005, 2006, 2008, 2025, 2032, 2034, 2035, 2037, 2104 |
| 2008 | 2 | 1 | None | 2006 | 1000, 2000, 2030, 2034, 2040 |
| 2025 | 1 | 0 | None | None | 1000, 2000 |
| 2092 | 17 | 16 | None | 2006, 2008, 2030, 2031, 2032, 2035, 2043, 2046, 2086, 2094, 2104, 3338, 3344, 3345, 3369, 3388 | 1000, 2034 |
