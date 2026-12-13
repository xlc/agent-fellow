# Core database growth

The local replay grew by **5,415 bytes and 3.86 observations per evaluated block**, including SQLite indexes and delivery history. At the replay's assumed cadence, that is about **188 MiB per day** or **5.50 GiB in 30 days** after WAL checkpointing. These figures apply to the fixture's workload. [Measurement script](../../scripts/measure-core.ts)

## Reproduce

```sh
bun --no-env-file scripts/measure-core.ts
```

The script uses a disposable SQLite database and the five chains and 19 check definitions in the [example configuration](../../config.example.ts). One round advances each chain by one block on a synthetic 12-second clock. Every twentieth round also replaces the first chain's selected block and corrects its earlier results. Configured error alerts are exercised in short episodes. The core claims and records successful delivery using local receipts. The run exercises core ingest and queries without running chain RPC, monitor storage replication, invariant computation, provider delivery, or live governance.

## Database size

Measured on arm64 macOS with Bun 1.4.4. Database bytes are sampled after a truncating checkpoint. WAL bytes are the file size just before that checkpoint. The freelist was empty at both samples, and both checkpoints left an empty WAL.

| Metric | 100 rounds | 1,000 rounds |
| --- | ---: | ---: |
| Evaluated blocks, including replacements | 505 | 5,050 |
| Passing results | 1,859 | 18,590 |
| Error results | 66 | 660 |
| Fork corrections | 25 | 250 |
| Notification actions, including corrections | 24 | 204 |
| Delivery attempts | 24 | 204 |
| Database bytes | 2,859,008 | 27,467,776 |
| WAL bytes before checkpoint | 844,632 | 3,431,992 |
| Elapsed time | 0.66 s | 5.14 s |

Between samples, 4,545 evaluations added 17,550 observations and 24,608,768 database bytes. At 7,200 rounds per day, the same mix would add about 140,400 observations daily. Real chain cadence, enabled checks, result payload sizes, and delivery activity determine the actual growth rate.

## Operation latency

Timings are milliseconds. Writes are sampled in the final 100 rounds of each history size. Correction timings cover the five receipts in one replacement batch. Status and acknowledgment timings each include 25 calls at the sample boundary.

| Operation | 100 rounds, samples | Median | P95 | 1,000 rounds, samples | Median | P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Record one result and its effects | 1,925 | 0.182 | 0.284 | 1,925 | 0.159 | 0.261 |
| Apply a correction batch | 5 | 1.523 | 6.128 | 5 | 1.505 | 2.387 |
| Claim a due delivery | 24 | 0.291 | 1.281 | 20 | 0.207 | 0.848 |
| Read operator status | 25 | 0.634 | 0.731 | 25 | 0.653 | 0.833 |
| Record a known-issue acknowledgment | 25 | 0.096 | 0.286 | 25 | 0.074 | 0.104 |

Observed latencies stayed in the same range across these sample sizes. The correction sample is too small to estimate production tail latency. SQLite's operator queries use the check-sequence index for latest observations and the evidence index for per-chain delivery lookup. The delivery lookup sorts its matching rows, and the latest route query scans actions in row order. Reassess those queries if delivery history grows substantially. [Operator status queries](../../src/operator/status.ts#L155)

## Retention decision

Keep the current retention policy while establishing a production disk budget and measuring actual workload growth. The local data identifies finalized, superseded passing results as the first candidates for a separate compaction change. Before selecting them, account for the following references and ordering rules.

| Evidence | What depends on it |
| --- | --- |
| Accepted monitor receipt identity and payload | Replay comparison distinguishes an identical receipt from a conflicting reuse of its ID. The last accepted position also detects a stale or missing monitor checkpoint. [Receipt transaction](../../src/db/core-repository.ts) |
| Results after the last recorded finalized boundary, plus results outside its receipt coverage | A partial monitor repair classifies these results on finalized ancestry and keeps both passes and violations available for correction. Executable results awaiting classification or recheck also need their original block identity. [Monitor repair](../../src/operator/repair-monitor.ts) · [Executable classification](../../src/core/script-observations.ts) |
| Incident opening, resolution, and surviving passes | Incident foreign keys reference opening and resolution records. A surviving earlier pass can also bound incident reconstruction or invalidate a known-issue acknowledgment, even without a direct reference. [Incident reconstruction](../../src/core/incidents.ts) · [Acknowledgment](../../src/core/chat-commands.ts) |
| Latest result and delivery evidence | Operator status reads the latest surviving result for each configured check and revision. Alert actions reference evidence by foreign key, and correction payloads refer to orphaned result IDs. The delivery receipt and original route are needed for follow-up. [Core schema](../../src/db/core-schema.ts) · [Alert correction](../../src/core/alerts.ts) |
| Governance evidence and unresolved attempts | Pause actions reference observations and attempts retain submission evidence that may still require reconciliation. [Governance attempts](../../src/core/governance-attempts.ts) |

A compaction change needs a replay contract for any discarded receipt payload, before-and-after comparisons of incident and action history, and recovery tests around bounded cleanup transactions.
