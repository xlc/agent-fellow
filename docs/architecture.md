# Architecture

Agent Fellow evaluates reactive invariants at the latest best block and can alert before finality. Finality bounds rollback. The core retains violations and their source hashes even after a fork. The shipped service has no verified live Fellowship Pause adapter. [Remaining V1 work](v1-implementation-plan.md) · [Pause prerequisites](operations.md#fellowship-pause-support)

## Process model and ownership

The core service owns configuration, subprocess supervision, incidents, rules, signing, governance, and delivery records.

Each monitored genesis has one Bun subprocess and one state-transition writer. The monitor owns the following resources.

- The configured PAPI chain session and live storage-change source.
- One in-memory raw-state cache covering the active declarations.
- One rolling SQLite snapshot with a best-head checkpoint and undo history back to the finalized boundary.
- Shared decoded storage views and MobX collections built from the deduplicated watches of active checks.
- All configured reactive invariant instances for that chain.
- A durable result outbox.

The core stores `agent.sqlite` under the configured `dataDirectory`. Each monitored chain stores `chains/<genesis-hash>/state.sqlite` there. The bundled Compose deployment uses `/var/lib/agent-fellow` on the Agent Fellow data volume. Identify chains by genesis hash, with names used only as labels. [Backup and restore](operations.md#back-up-and-restore-a-release)

Governance-only connections can query specific finalized storage without starting a monitor. Owner-written executable checks run as subprocesses on their configured schedules. Their chain session verifies genesis, follows heads, and retains the selected block for the run. Reactive monitors also subscribe to storage changes and read pinned storage and runtime metadata.

Pino writes monitor logs to stderr. Monitor stdout carries protocol messages.

## Chain access and watched state

### Domain contracts

The chain adapter exposes the verified `genesisHash` and a single `heads(signal)` stream of best-head, finalized-head, head-gap, and storage-gap events. Best-head events carry the block reference and observation time. Use `retainBlock(hash)` while a head waits for evaluation and release it when processing finishes or the head is discarded. [State source contract](../src/chain/source.ts)

- `writesAt(hash, watch, waitMs, signal)` returns writes for the selected block and the watch coverage the source can establish. A batch with no changes establishes no writes only for the scopes listed in `covered`.
- `withBlock(hash, signal, work)` scopes reads to a pinned block. `PinnedBlock.snapshot(watch)` emits row batches followed by a `complete` event with the block hash and coverage. Treat the rows as provisional until that event confirms the requested hash and complete coverage.
- `PinnedBlock.runtime()` returns the runtime installed in the selected block's post-state. `executionRuntime()` returns the runtime that executed the block when available. Use PAPI metadata and SCALE codecs at this boundary.

A `WatchPlan` declares exact storage addresses and main- or child-trie prefixes. A storage address includes a trie identifier and key. A `null` trie identifies the main trie. A `null` value in a `StorageChange` represents absence. An empty byte array is a stored value.

### Best-head reconciliation

Use `bestBlockChanged` from `chainHead_v1_follow` to select the target and retain its hash and ancestry. Join live writes to blocks by hash and apply only complete transitions. A standalone storage notification can arrive out of order or omit blocks with no relevant writes. A missing notification requires reconciliation unless the source establishes complete coverage for that block. [12]

- Use the storage-change feed for high-cardinality watches such as `System.Account`. Deduplicate exact keys and use a pinned, batched read where that is cheaper. Treat absent keys as dependencies so later creations are visible.
- Enumerate each declared main-trie prefix at baseline. Use disjoint subprefixes to bound the size of each read for large fixed-width maps. Include empty buckets so later creations are visible.
- When the feed has a gap, pin the target block, read the declared exact keys, and enumerate every declared prefix. Reconcile insertions, updates, and deletions against the cache. [13]
- Verify coverage of all declarations before advancing the checkpoint. A missing result from a successful exact read is an absent value. A canceled or incomplete operation leaves the checkpoint intact.

Declare child-trie dependencies with their child identifiers. The monitor allows child-trie watches only on Polkadot Asset Hub, identified by its genesis hash. On other chains, checks with child-trie dependencies report `unsupported`. The stock node's wildcard feed includes main-trie writes. Use block-specific child reads and prefix enumeration for declared child dependencies.

### Transfer events and balance outliers

Both detectors produce notification-only evidence. The [occurrence identity](../src/chain/event-evidence.ts) includes genesis, detector and source block hash. Transfers add the absolute event index, balance changes add the account, and a burst uses its closing block. A branch update has its own receipt. The core checks monitor readiness for delivery and uses indexed receipt evidence to look up prior deliveries for the occurrence. Corrections and reinstatements follow the initial notice's route and wait for the reconciliation attempt. An inconclusive lookup leaves the original notice potentially visible, so later branch changes still trigger corrections. [Detector delivery](../src/core/event-notices.ts)

**Transfer events.** A net storage change can hide an intermediate transfer. The [chain reader](../src/chain/client.ts) takes the explicit `System.Events` value for the source hash from the feed or reads it at that hash. The [decoder](../src/chain/events.ts) uses execution metadata and the entire ordered vector, so two transfers in a batch have distinct indexes. The monitor tracks empty scans and gaps independently of the state checkpoint. Catch-up commits can advance receipt ordering without refreshing the last invariant evaluation. [Scan history](../src/db/event-history.ts) · [Transfer operations](operations.md#monitor-large-dot-transfers)

**Native balance outliers.** The monitor watches the full `System.Account` prefix. For each covered consecutive block with a compatible layout, it compares touched accounts against their prior values using the feed or pinned reconciliation. A missing endpoint contributes zero. A skipped transition, incompatible layout or decoding failure leaves a gap. Samples and findings commit with the state checkpoint. A fork preserves samples on shared ancestry and retains unfinalized branch samples for reinstatement. [Balance changes](../src/chain/account-balances.ts) · [Outlier operations](operations.md#monitor-native-balance-outliers)

The fixed decrease policy begins at the first covered parent-child pair after activation. For each account it compares the opening total minus the closing total with the configured inclusive minimum using exact integers. It creates no scoring window. Policy changes preserve already sampled heights and finish any open percentile window before activating. New percentile policies start at an aligned window boundary. The [fixed decrease receipt](../src/chain/event-evidence.ts) identifies the account and source block and carries both totals and the minimum.

Use rolling nearest-rank percentiles with strict exceedance. On the first eligible sample in a scoring window, take the monitor's applied finalized height and cap it at the block before that window. Round down to the previous aligned window end and take the configured number of training windows ending there. A hole anywhere in that range makes the model unavailable for the scoring window. Freeze the fit or its unavailable reason, including across forks and later finality updates. Record the training range, sample size, cutoff, and policy revision with each finding. Require the configured minimum number of ranks above each cutoff and bound how far the aligned training end can lag. Zero-change blocks count in burst coverage and contribute no size samples. [Model fitting](../src/statistics/outliers.ts) · [Window persistence](../src/db/outlier-history.ts)

### Forks and rollback

1. Find the common ancestor of the applied best head and the replacement best head, including switches at the same height or to a shorter branch.
2. Undo orphaned transitions newest-first. Restore the previous raw values, storage declarations, runtime selection, and migration observations for the ancestor.
3. Apply complete replacement-branch transitions in parent order. If writes for that branch are missing, reconcile against pinned state at its best block. Preserve a rollback path to the finalized boundary even when recovery skips intermediate evaluations.
4. Settle and evaluate the replacement best head. Commit its state, undo records, and corrections for orphaned results together. Publish the corrections and replacement results promptly.

Advance the rollback boundary when the source reports a descendant of the previous finalized block as finalized. Prune obsolete undo data only after the applied state and persisted ancestry establish the new boundary. If ancestry or undo data is missing, reconstruct from a verified ancestor or rebuild at the latest best head with a recoverable finalized checkpoint. A source that attempts to replace previously finalized ancestry must be resynchronized before its updates can be applied.

### Validation

Validate chain identity, runtime layout, target hash, ancestry, operation completion, and declared storage coverage. Record which full node the monitor trusts for storage values. Recover missing or inconsistent writes with complete pinned reads from that node. [Fork simulation](operations.md#fork-simulation) exercises branch selection independently of storage.

No cryptographic trie reconstruction or multiple-provider verification is required for V1. An interrupted stream is not a complete snapshot or diff.

## Persistent rolling snapshot

### Monitor schema

The [monitor schema](../src/db/monitor-schema.ts) separates the following records from the [core database](../src/db/core-schema.ts).

| Records | Role |
| --- | --- |
| `state_generations`, `raw_storage`, `monitor_checkpoint` | Active snapshot, best and finalized blocks, receipt sequence and evaluation sequence. The main trie uses an empty BLOB identifier. |
| `applied_transitions`, `storage_undo`, `runtime_metadata`, `migration_observations` | Direct and net transitions, previous values, decoding context and restart-safe migration state. |
| `retractable_results`, `result_outbox`, `sync_events` | Correction targets, ordered unacknowledged frames and skipped intervals. |
| `event_progress`, `event_scans`, `event_gaps` | Transfer coverage and matches across snapshot generations. |
| `outlier_policies`, `outlier_windows`, `outlier_blocks` | Policy activation, frozen models, per-block samples and findings. |

### Atomic persistence

For an ordinary transition, commit raw upserts/deletes, previous values for undo, the best-head checkpoint, migration observations, and result outbox entries in one synchronous transaction. Store absence separately from an empty value. On a fork, the same durability boundary covers the replacement state and its correction messages. Persist any metadata referenced by a checkpoint or undo entry through its retention window.

For a new snapshot of the watched state, import into an inactive generation. Switch the active generation and checkpoint only after the import and initial evaluation finish. Preserve the outbox across generation changes. Delete obsolete state generations in bounded batches afterward.

A crash during download leaves the previous generation intact. A crash during activation leaves either the old or new generation active, never a mixture.

The [Drizzle connection](../src/db/connection.ts) uses `bun:sqlite` with WAL and `synchronous=FULL`. Stream rows during restoration and rebuild decoded values, MobX graphs and per-entry contributions from durable state.

## Atomic transition processing

MobX actions delay reactions until the outer action completes, but a chain of custom incremental operators still needs an explicit settlement boundary. `observe()` ignores transactions, so it must not publish check results. [14], [17]

Each evaluation run has a wall-clock deadline covering reads, computation, and settlement. Only a complete evaluation can advance the checkpoint. For each complete best-head transition:

1. Retrieve all raw changes and required runtime metadata before mutation.
2. Apply raw changes and control context inside a synchronous outer MobX action.
3. Before that action exits, explicitly resolve affected runtime/migration selectors and dispose incompatible branches. Build the selected compatible branches against the complete new state.
4. Release the action, then drain affected projection and collection work until stable; batch aggregate updates and drain downstream operators.
5. Evaluate/stage invariant outcomes after collection work settles. Reuse cached results whose dependencies did not change.
6. Commit state, checkpoint, required metadata, migration observations, and outbox together.
7. Publish committed results to the core.

Use documented per-reaction scheduler callbacks for collection/result queues. Scheduler priority alone is not the guard against incompatible decoding: branch selection and disposal happen before the outer action releases reactions. This coordinates MobX with incremental operators; it does not replace its dependency engine. Queue tasks carry scope/generation identities so disposed work cannot run. [14]

No network I/O or `await` occurs during settlement or database transactions. Result observers perform no external actions. When an incremental cycle or nonconverging job belongs to a branch, dispose that branch, report an execution error for its roots and settle the remaining work. Rebuild the failed branch on its next eligible evaluation.

If one check fails, record its execution failure and keep unrelated checks running. If state application or shared settlement becomes inconsistent, discard the tentative memory state and restore the last durable checkpoint. A failed SQLite commit also requires restoring memory before processing another transition.

The block identity belongs to the result envelope. Do not invalidate every computation merely because the block number changed; only checks that read block context should depend on it.

On branch replacement, detach orphaned runtime and migration contexts before decoding the replacement state. Keep rollback and replay internal and publish invariant results only for the selected best head.

## Results, core rules, and governance

### Reliable monitor protocol

Use versioned NDJSON over stdout/stdin. The core initializes each monitor, acknowledges committed receipts and requests shutdown. The monitor reports health, results, corrections, heartbeats and evaluation boundaries. Flush the start frame before beginning a run. It starts the supervisor’s evaluation deadline. A preceding ready checkpoint on the same branch stays eligible within the buffer and freshness limits until the next committed evaluation, loss of liveness or a revocation. A synchronous run can span several heartbeat intervals. Heartbeats during the run leave its deadline fixed. The finish frame clears the preceding ready checkpoint. Send the new ready marker once its committed results have been written.

A result contains a stable ID, chain genesis hash, committed transition sequence, block hash/number, check ID/revision, branch/runtime identity, and outcome. When a result exceeds 1 MiB, the outbox preserves its outcome and fingerprint, replaces details with an omission marker, truncates long messages and reasons, and represents unusually long identity strings by their SHA-256 digests. A correction references the orphaned result and the replacement best block. The transition sequence distinguishes new evaluations when a previously orphaned block becomes best again.

Detector receipts carry both the commit's selected head and the occurrence's source block and branch status. [Transfer events and balance outliers](#transfer-events-and-balance-outliers)

The monitor persists results before sending. The core records a result and its planned actions atomically before acknowledging it. Unacknowledged results are resent. When a duplicate ID is already durably recorded, acknowledge it again without recreating actions. Acknowledgement permits outbox cleanup.

A ready checkpoint reports the applied finalized boundary. The core records it after ingesting the preceding receipts. On startup the core compares its latest monitor receipt with the active monitor checkpoint and holds new sends backed by unchecked evidence if the monitor is missing or behind. Core-only repair verifies invariant evidence against retained finalized ancestry and replays corrections before installing a finalized snapshot. [Repair procedure](operations.md#rebuild-a-monitor-from-a-surviving-core-database) · [Paired restore](operations.md#back-up-and-restore-a-release)

This provides at-least-once delivery. A governance submission requires a supported, evaluated violation detected at a selected best head. A processing or delivery delay of a few blocks is acceptable within the configured freshness limit. Revalidate eligibility before signing and discard superseded pending actions. Historical replay serves recovery and incident history.

### Core behavior

Persist check outcomes, incidents, action attempts, referendum IDs, votes, and notification status in the core database. The core translates monitor receipts into observations at ingestion. Executable checks write core observations directly and apply their effects after branch classification.

Rules map an evaluated warning/error to configured actions. A Pause rule must name a configured accounting monitor invariant. Track alert delivery by incident, notification route, and severity. The core applies the configured repeat policy before queuing a delivery. Keep notification retries independent from governance retries.

Notify as soon as an unsuppressed best-head violation commits and matches an alert rule. Include the block hash and the provisional status. Configured suppression keeps the observation and incident and reports fresh matches periodically in the local log. If a fork orphans the block, retain the violation and its block hash as bug evidence. Include the updated branch status in queued alerts and send a follow-up for alerts already delivered. Record the replacement evaluation separately and revalidate pending actions before signing.

With a verified target adapter, the governance executor has these responsibilities.

- Constructs only owner-configured Pause-track actions. Script output cannot specify transactions.
- Looks for an equivalent existing referendum before creating one.
- Submits any required proposal/preimage and then votes as authorized.
- Uses a restricted proxy and keeps the primary Fellowship key outside the service.
- Verifies finalization and the inner proxy-call outcome.
- Reconciles uncertain submissions before retrying.

[Adapter verification](operations.md#fellowship-pause-support) · [Unsigned export](operations.md#export-unsigned-governance-transactions)

### Executable checks and notifications

The core launches [executable checks](operations.md#run-an-executable-check) with argument arrays, explicit environments, timeouts and bounded output. It excludes signing secrets and uses `--no-env-file` for Bun subprocesses. These controls limit accidental inheritance. Only run trusted owner code.

Each notification route selects a named provider and destination. The core records both when it queues a delivery and reuses them for retries, reconciliation, and fork corrections. Built-in providers use Chat SDK. Slack, Telegram, and send-only Matrix routes use the bundled notifier subprocess. A command-enabled Matrix provider uses one persistent subprocess for encrypted sync and outbound delivery. The subprocess holds the exclusive device lock for its sync and encryption state. Custom scripts receive a destination, delivery ID, and rendered message as arguments and return a delivery result. [18]

Slack and Telegram receive authenticated webhooks. Matrix receives commands through sync in encrypted rooms. The core checks the provider, destination, and owner ID before applying a command. Slack also checks the workspace. Typed commands, bot mentions, and alert actions share the same command handler. An alert action resolves to the original delivery on that provider and destination. The core commits acknowledgments and removals with their provider event IDs and returns the recorded outcome on redelivery. The latest command for a finding scope determines its acknowledgment, subject to surviving passes.

[Chat queries](operations.md#observe-and-control-the-agent-in-chat) use core receipts and live monitor state. A timed watch belongs to one provider, destination and owner and runs only for the lifetime of the service. An on-demand executable request wakes the existing scheduler only while it is waiting for its next interval. Both controls record the provider event before changing in-memory state. Duplicate events have no further effect. Neither control changes signing eligibility.

## Related docs

- [Writing invariants](writing-invariants.md) covers computations, runtime selection, and migration handling.
- [Operations](operations.md) covers startup, recovery, and configuration.
- [Core database growth](implementation/core-database-growth.md) records local measurements and the evidence retention dependencies.

[12]: https://paritytech.github.io/json-rpc-interface-spec/api/chainHead_v1_follow.html "Best heads, finality, and block pins"
[13]: https://paritytech.github.io/json-rpc-interface-spec/api/chainHead_v1_storage.html "Exact reads and prefix enumeration"
[14]: https://mobx.js.org/reactions.html "MobX reaction scheduling, errors, and disposal"
[17]: https://mobx.js.org/intercept-and-observe.html "observe does not respect transactions"
[18]: https://chat-sdk.dev/docs/create-chat-sdk "Chat SDK adapter catalog"
