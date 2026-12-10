# 03. Monitor persistence and recovery primitives

Keep one durable watched-state snapshot per chain in `data/chains/<genesis-hash>/state.sqlite`. After opening the database, the monitor can restore the last applied best head, roll it back to its durable finalized boundary, and replay committed messages awaiting acknowledgement.

## Ownership and handoffs

- Own `src/db/connection.ts`, `src/db/bytes.ts`, `src/db/monitor-schema.ts`, `src/db/state-repository.ts`, `src/db/outbox.ts`, `drizzle.monitor.config.ts`, `drizzle/monitor/`, and `tests/db/persistence.test.ts`. Share the connection helper with [07](07-core-incidents-and-scripts.md), which owns the core schema and migration set.
- [06](06-monitor-orchestration.md) supplies pinned coverage, verified ancestry, settled outcomes, and the replacement plan. The repository exposes checkpoint and undo reads, streaming state restore, snapshot batch writes, and synchronous commit and activation operations. [05](05-runtime-and-invariants.md) owns runtime selection and the meaning of migration observations. Use the [01 protocol](01-service-foundations.md#monitor-protocol) for message encoding and identity.
- Review the specific monitor tables, indexes, retention, and migration effects with the owner before editing schema files or generating SQL.

## Database and durable records

Use a private `bun:sqlite` connection through Drizzle. Open with WAL and `synchronous=FULL`, check the stored genesis of an existing monitor database before migrating or restoring it, and apply the monitor migrations before starting the writer. Keep statements and transactions on the same connection. Prepare repeated writes and use row iteration to rebuild the raw cache without a second in-memory copy. [Bun SQLite](https://bun.com/docs/runtime/sqlite) · [SQLite durability settings](https://sqlite.org/pragma.html#pragma_synchronous)

| Record | Durable contents and access |
| --- | --- |
| `monitor_checkpoint` | A singleton with the genesis hash, active generation, applied best and finalized block references, last committed result sequence, selected watch plan, and runtime references. Each block reference includes number, hash, parent hash, and state root. Initialize chain identity before the first import and allow an empty checkpoint until first activation. |
| `state_generations` | Generation ID, download base block, loading or complete status, and creation time. The checkpoint selects the active generation. A completed download can still be inactive while evaluation or catch-up runs. |
| `raw_storage` | `(generation_id, trie, key)` primary key and non-null BLOB value. Encode the main trie as an empty non-null BLOB and validate child identifiers at the repository boundary. Key identity follows byte content. An absent key has no row, and zero-length bytes are a value. |
| `applied_transitions` and `storage_undo` | The ordered rollback path for the generation and the previous row for each changed address per transition. Each transition records its source and target blocks, whether it is direct or a net reconciliation, and the prior watch, runtime, and migration state needed to restore its source. Persist previous values as nullable BLOBs in undo rows. SQL `NULL` restores absence, an empty BLOB restores an empty value, and a missing undo row means that address was untouched. |
| `runtime_metadata` | Metadata bytes and descriptors keyed by code and metadata identity within the chain database. Retain identities referenced by the checkpoint, rollback history, or an in-flight import. |
| `migration_observations` | Current observations keyed by the identity supplied by unit 05. Preserve the observation block, progress and health bookkeeping, and explicitly unknown times. Record prior values or absence in undo for changed observations. |
| `retractable_results` | Result ID and block identity for each result on the applied branch above the durable finalized boundary. Look up candidates by block height and hash. This index is independent of generation and delivery. |
| `result_outbox` | Immutable encoded frames with unique message IDs and a unique `(transition_sequence, ordinal)` ordering key. Row presence means delivery is pending. The outbox is chain-wide and survives generation cleanup. |
| `sync_events` | Recovery reason and source and target blocks for skipped intervals. Keep diagnostic retention independent of undo and outbox retention. |

Normalize driver BLOBs on read and write. Preserve chain values as SCALE bytes and encode large integers as decimal strings in JSON. Persist only inputs and durable outcomes. Rebuild decoded views, MobX graphs, and per-entry contributions on restore.

## Commit and restore

1. Take the expected checkpoint, staged raw changes and rollback records, watch and runtime context, migration observations, and settled outcomes from the single writer. Check the expected generation, best block, sequence, and finalized boundary before applying the commit. Validate new rollback links against the retained path or finalized baseline. Fetch RPC data and finish settlement before opening the transaction.
2. For a direct advance, store the pre-transition value once per changed address and apply the final value or deletion. Include additions and removals due to watch-plan changes. For a fork, replace the old suffix of the rollback path and install the replacement state in one transaction. Restoring rows newest-first must also restore the watch plan, runtime references, and migration observations before unit 06 evaluates the replacement branch.
3. In the same transaction, update the checkpoint, required metadata and observations, result index, outbox, and any associated recovery event. Allocate the next sequence from the singleton checkpoint in each evaluation commit, including activation and same-hash warm-start evaluation. Preserve the existing ancestry on a same-hash refresh. If the refreshed inputs change stored state above finality, update the last reverse delta so it still restores the same source snapshot. Finality maintenance and ACKs consume no evaluation sequence.
4. Publish only after commit. If mutation, settlement, or commit fails, unit 06 discards tentative memory and reloads the durable checkpoint before retrying. Restore the active generation row by row, with its matching watches, runtime metadata, observations, and rollback path. If the cache is unusable, rebuild through activation while preserving chain identity, the sequence, and the result history needed for corrections.

## Import, rollback, and finality

Import pinned reads into an inactive generation in bounded batches. Mark the download complete only after all required reads finish and coverage is verified. Before activation, reconcile that generation to the selected best head, finish evaluation, and establish a rollback path to its verified finalized ancestor. Atomically switch the checkpoint, install the prepared rollback path and observations, and commit the results and any corrections. A crash before activation leaves the prior checkpoint available. On restart, discard abandoned imports and clean retired generations in bounded transactions after checking their references. Remove dependent rows in batches before deleting the generation so a cascade cannot turn cleanup into one large write.

Represent a recovery that skips intermediate blocks as one net transition from a verified ancestor to the reconciled target. Build its reverse delta from the two watched snapshots, covering entries present at either endpoint and restoring the source watch, runtime, and migration state. Reuse the source state if it can be restored locally, or read it at its pinned hash. Where a pinned baseline cannot establish historical migration progress or start times, persist those fields as unknown. Cold activation can use one net transition from finalized to best, or an empty rollback path when they are the same block. The reverse delta retains the recoverable baseline without a permanent second full snapshot.

A net transition can restore its source directly. For a fork inside that interval, undo to the source and reconcile pinned state on the replacement branch. Use verified block ancestry to classify retained results, including results at heights skipped by the replacement; the rollback path alone may omit those blocks.

Advance finality only after proving the new block descends from the durable finalized block and belongs to the applied branch.

- At a rollback endpoint, atomically advance the boundary and make undo through that endpoint eligible for pruning.
- Inside a net transition, read the new finalized state at its pinned hash. Reconstruct the net transition's target by undoing any newer transitions in staging. Build a reverse delta from that target to the new finalized state, including its watch, runtime, and migration context. Install the new boundary and replacement delta together. Keep the best snapshot and newer undo intact.
- If reads are incomplete, preserve the old path until unit 06 can retry or activate a verified replacement generation. If ancestry needed to classify results or establish the boundary is unavailable, retain the durable records and let unit 06 report the source as unsynchronized.

## Result replay and corrections

Keep the original message ID, payload, and observation time on replay. Read pending frames in bounded batches in sequence and ordinal order, with corrections before replacement results for the same commit. After unit 01 validates the ACK for the bound chain, delete only the matching outbox row. Duplicate or late ACKs have no effect once that row is gone.

On replacement, stage one correction for each retained result proven to be orphaned, even if its original frame is still pending or was already acknowledged. Enqueue the correction and remove that result from the retractable index in the same transaction. Keep still-canonical results above the durable finalized boundary for future forks. Once a result is proven finalized, its index row can be pruned regardless of delivery. An orphaned block that becomes best again receives fresh result IDs under the new sequence.

## Acceptance

- In a temporary file-backed database, verify byte-content identity, child and main trie separation, and missing versus empty values through writes, restore, and undo. Reject a mismatched genesis on reopen. Cover a watch expansion and contraction, a runtime change, and migration observations with unknown start times. Compare restored rows and control state with independent expected snapshots at each rollback endpoint.
- Reopen the same database after interrupting an import, failing activation or a regular commit mid-transaction, and committing before any publish. Verify checkpoint, sequence, raw state, undo, observations, and pending frames agree. Exercise bounded cleanup of abandoned and retired generations, metadata retained by undo, and pending frames from a prior generation.
- Exercise a fork inside a net-recovered interval, then advance finality into a net interval and fork above the rebased boundary. Assert pinned-state equivalence after reopening, including newer undo after the split. Incomplete rebase reads and conflicting finalized ancestry leave the old durable rollback path intact.
- Replay across restart, ACK the same ID twice, and fork with both acknowledged and still-pending results. Verify a single correction per orphan, no correction for a retained common ancestor, and ordering before replacement results. Verify fresh IDs on re-selection and a same-hash refresh that changes the watch plan. After that refresh, undo the last transition and compare with its original source snapshot. Use [unit 06's fixture](06-monitor-orchestration.md#acceptance) to compare the recovered output with an independent full calculation.
- Run `bun run check` and `bun run test`.

See [persistent rolling snapshot](../architecture.md#persistent-rolling-snapshot) and [the V1 persistence paths](../v1-implementation-plan.md#persistence).
