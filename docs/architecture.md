# Architecture

This document specifies the V1 architecture for `agent-fellow`. See the [implementation plan](v1-implementation-plan.md) for remaining work and its acceptance criteria.

## Goal and architectural decisions

Build an independently operated Bun/TypeScript service that evaluates reactive invariants at the latest best block and sends alerts as soon as evaluation finishes. It can also execute owner-configured Fellowship Pause-track proposal and voting actions through a restricted proxy.

The monitor uses a pruned full node for best-head events, live storage changes, and reads at retained blocks, including recovery after gaps. It keeps a local cache of the keys and prefixes that its invariants declare. Tests supply simulated storage through Chopsticks.

Decisions:

- Use MobX core for reactivity, with focused incremental collection helpers.
- Use `bun:sqlite` through Drizzle ORM; use Drizzle Kit for local database migrations.
- Discover each invariant's dependencies for the selected runtime branch, then share and deduplicate those keys and prefixes across the chain monitor.
- Run one monitor subprocess per chain; share raw state, decoded views, and computations across its invariants.
- Maintain the persisted snapshot continuously as accepted state transitions arrive.
- Keep reactive graphs and intermediate computation caches in memory; rebuild them from local state after restart.
- Follow the best chain selected by the configured provider. Send alerts for its best head before finality and preserve observed violations and update the branch status of their blocks after a fork.
- Use the finalized head as the rollback boundary. Keep enough history to reverse every applied transition above it.
- Recover by reconciling watched values at the latest best block. Rebuild the watched snapshot if its cached state or declarations are unusable.
- Make invariants explicitly aware of runtime versions, storage layouts, and migration phases.
- Support temporary deferral of individual invariants during multi-block migrations.

V1 includes reactive checks, executable checks, persistent incidents/actions, proxy governance, and notifications. Off-chain coordination between operators remains outside V1. Owner scripts may use external analysis tools; the core remains deterministic.

## Process model and ownership

The core service owns configuration, subprocess supervision, incidents, rules, signing, governance, and delivery records.

Each chain monitor owns:

- The configured PAPI chain session and live storage-change source.
- One in-memory raw-state cache covering the active declarations.
- One rolling SQLite snapshot with a best-head checkpoint and undo history back to the finalized boundary.
- Shared decoded storage views and reactive collections.
- All configured reactive invariant instances for that chain.
- A durable result outbox.

Use `data/agent.sqlite` for core records and `data/chains/<genesis-hash>/state.sqlite` for each monitored chain. Identify chains by genesis hash, with names used only as labels.

Governance-only connections can query specific finalized storage without starting a monitor. Owner-written executable checks run as subprocesses on their configured schedules. Their chain session verifies genesis, follows heads, and retains the selected block for the run. Reactive monitors also subscribe to storage changes and read pinned storage and runtime metadata.

Use Pino for structured logs. Monitor stdout carries protocol messages; monitor logs go to stderr.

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

### Native balance outliers

An opted-in balance model adds the complete `System.Account` prefix to the chain's storage watch. It compares touched accounts with the verified parent state under the same storage layout. Missing rows at either endpoint contribute zero. An observed block with no balance changes contributes zero activity. Skipped blocks and incompatible layouts leave holes in training coverage. Changes to `free + reserved` are net state movements and can include fees, rewards, issuance and other balance mutations.

The fixed decrease policy evaluates the first covered parent-child pair. For each account it compares the opening total minus the closing total with the configured inclusive minimum using exact integers. It creates no scoring window. A policy change preserves already sampled heights on shorter forks and any open percentile window. The [receipt](../src/chain/event-evidence.ts) identifies the account and source block and carries both totals and the minimum.

Commit samples, findings, corrected branch states and their outbox receipts with the state checkpoint. Fit each scoring window from complete finalized samples and keep its cutoff fixed across forks. Balance receipts use the notification-only occurrence lifecycle, with genesis, detector, source block and account identifying an individual change. The independent fixed DOT transfer policy uses event reads.

### Forks and rollback

1. Find the common ancestor of the applied best head and the replacement best head, including switches at the same height or to a shorter branch.
2. Undo orphaned transitions newest-first. Restore the previous raw values, storage declarations, runtime selection, and migration observations for the ancestor.
3. Apply complete replacement-branch transitions in parent order. If writes for that branch are missing, reconcile against pinned state at its best block. Preserve a rollback path to the finalized boundary even when recovery skips intermediate evaluations.
4. Settle and evaluate the replacement best head. Commit its state, undo records, and corrections for orphaned results together. Publish the corrections and replacement results promptly.

Advance the rollback boundary when the source reports a descendant of the previous finalized block as finalized. Prune obsolete undo data only after the applied state and persisted ancestry establish the new boundary. If ancestry or undo data is missing, reconstruct from a verified ancestor or rebuild at the latest best head with a recoverable finalized checkpoint. A source that attempts to replace previously finalized ancestry must be resynchronized before its updates can be applied.

### Validation

Validate chain identity, runtime layout, target hash, ancestry, operation completion, and declared storage coverage. Record which full node the monitor trusts for storage values. Recover missing or inconsistent writes with complete pinned reads from that node. A fork fixture supplies best-head and finality events independently while Chopsticks serves simulated storage.

No cryptographic trie reconstruction or multiple-provider verification is required for V1. An interrupted stream is not a complete snapshot or diff.

## Persistent rolling snapshot

### Monitor schema

Define these Drizzle tables:

- `state_generations`: generation ID, snapshot base block, loading/complete status, creation time.
- `raw_storage`: generation ID, trie BLOB, key BLOB, value BLOB; composite primary key `(generation_id, trie, key)`.
- `monitor_checkpoint`: active generation, genesis hash, block number/hash, parent hash, state root, runtime identity, update time.
- `runtime_metadata`: metadata bytes and descriptors keyed by chain/code/metadata identity.
- `result_outbox`: stable message ID, block identity, check revision, payload, delivery state.
- `migration_observations`: current known migration, progress observation, last observation block, and restart-safe health bookkeeping.
- `sync_events`: resnapshot reasons and skipped intervals, with bounded retention.

Use a non-null empty BLOB as the main-trie identifier. Preserve the difference between a missing row and an empty value. Store balances as raw SCALE bytes or decimal strings in JSON; calculate with `bigint`.

### Atomic persistence

For an ordinary transition, commit raw upserts/deletes, previous values for undo, the best-head checkpoint, migration observations, and result outbox entries in one synchronous transaction. Store absence separately from an empty value. On a fork, the same durability boundary covers the replacement state and its correction messages. Persist any metadata referenced by a checkpoint or undo entry through its retention window.

For a new snapshot of the watched state, import into an inactive generation. Switch the active generation and checkpoint only after the import and initial evaluation finish. Preserve the outbox across generation changes. Delete obsolete state generations in bounded batches afterward.

A crash during download leaves the previous generation intact. A crash during activation leaves either the old or new generation active, never a mixture.

Use WAL and `synchronous=FULL` initially. Stream restoration instead of loading all rows into a second temporary array. Budget temporary disk space for both generations and the WAL.

### Persistence boundary

Persist raw state, metadata, checkpoints, operational records, and pending results. Keep decoded values, MobX graphs, and per-entry contributions in memory.

Rebuild computation caches after restart. Do not serialize TypeScript closures or claim that persisted raw state preserves in-memory computation caches.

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

No network I/O or `await` occurs during settlement or database transactions. Result observers perform no external actions. Reject cyclic operator graphs and fail nonconverging settlement instead of looping indefinitely or publishing partial values.

If one check fails, record its execution failure and keep unrelated checks running. If state application or shared settlement becomes inconsistent, discard the tentative memory state and restore the last durable checkpoint. A failed SQLite commit also requires restoring memory before processing another transition.

The block identity belongs to the result envelope. Do not invalidate every computation merely because the block number changed; only checks that read block context should depend on it.

On branch replacement, detach orphaned runtime and migration contexts before decoding the replacement state. Keep rollback and replay internal and publish invariant results only for the selected best head.

## Results, core rules, and governance

### Reliable monitor protocol

Use versioned NDJSON over stdout/stdin. The core initializes each monitor, acknowledges committed receipts and requests shutdown. The monitor reports health, results, corrections, heartbeats and evaluation boundaries. Flush the start frame before beginning a run. It starts the supervisor’s evaluation deadline. A preceding ready checkpoint on the same branch stays eligible within the buffer and freshness limits until the next committed evaluation, loss of liveness or a revocation. A synchronous run can span several heartbeat intervals. Heartbeats during the run leave its deadline fixed. The finish frame clears the preceding ready checkpoint. Send the new ready marker once its committed results have been written.

A result contains a stable ID, chain genesis hash, committed transition sequence, block hash/number, check ID/revision, branch/runtime identity, and outcome. A correction references the orphaned result and the replacement best block. The transition sequence distinguishes new evaluations when a previously orphaned block becomes best again.

A transfer event receipt carries the commit's selected head and the event's own source block and branch status. Individual transfers carry their absolute event index and amount. Statistical findings carry the baseline and cutoff used for that chain, in its native base units, and the core checks readiness for the source monitor before sending notifications. The monitor tracks blocks scanned independently of invariant evaluation, including scans with no matches and unresolved gaps. It commits event evidence and its outbox receipts together. Scan progress can advance across event-only commits while readiness continues to identify the last invariant evaluation. [Large transfer operations](operations.md#monitor-large-dot-transfers)

The monitor persists results before sending. The core records a result and its planned actions atomically before acknowledging it. Unacknowledged results are resent. When a duplicate ID is already durably recorded, acknowledge it again without recreating actions. Acknowledgement permits outbox cleanup.

A ready checkpoint reports the applied finalized boundary. The core records it after ingesting the preceding receipts. On startup the core compares its latest monitor receipt with the active monitor checkpoint and holds new sends backed by unchecked evidence if the monitor is missing or behind. Core-only repair verifies invariant evidence against retained finalized ancestry and replays corrections before installing a finalized snapshot. Use paired restore for a chain with event detection or event receipts. [Repair procedure](operations.md#rebuild-a-monitor-from-a-surviving-core-database) · [Paired restore](operations.md#back-up-and-restore-a-release)

This provides at-least-once delivery. A governance submission requires a supported, evaluated violation detected at a selected best head. A processing or delivery delay of a few blocks is acceptable within the configured freshness limit. Revalidate eligibility before signing and discard superseded pending actions. Historical replay serves recovery and incident history.

### Core behavior

Persist check outcomes, incidents, action attempts, referendum IDs, votes, and notification status in the core database. The core translates monitor receipts into observations at ingestion. Executable checks write core observations directly and apply their effects after branch classification.

Rules map an evaluated warning/error to configured actions. A Pause rule must name a configured accounting monitor invariant. Track alert delivery by incident, notification route, and severity. The core applies the configured repeat policy before queuing a delivery. Keep notification retries independent from governance retries.

Notify as soon as an unsuppressed best-head violation commits and matches an alert rule. Include the block hash and the provisional status. Configured suppression keeps the observation and incident and reports fresh matches periodically in the local log. If a fork orphans the block, retain the violation and its block hash as bug evidence. Include the updated branch status in queued alerts and send a follow-up for alerts already delivered. Record the replacement evaluation separately and revalidate pending actions before signing.

The governance executor:

- Constructs only owner-configured Pause-track actions.
- Looks for an equivalent existing referendum before creating one.
- Submits any required proposal/preimage and then votes as authorized.
- Uses a restricted proxy; keeps the primary Fellowship key outside the service.
- Verifies finalization and the inner proxy-call outcome.
- Reconciles uncertain submissions before retrying.

Validate track identifiers, proposal requirements, proxy filters, fees, and deposits against the intended governance runtime. No script message becomes executable transaction instructions.

Dry-run uses the same owner rule, runtime adapter, and verified outer call as live submission. It writes the unsigned extrinsic and call data to stdout after revalidating the source and target views. The service leaves signing and submission to the operator and continues reading the chain for subsequent eligible steps.

### Executable checks and notifications

Executable checks receive chain identity and the pinned best block hash/number as JSON on stdin. Preserve `ok`, `warning`, and `error` results, with separate execution failures for timeouts, crashes, or malformed output.

Spawn argument arrays with explicit environments, timeouts, and bounded output. Exclude signing secrets; use `--no-env-file` for Bun subprocesses. These controls prevent accidental inheritance, not malicious owner-code access.

Each notification route selects a named provider and destination. The core records both when it queues a delivery and reuses them for retries, reconciliation, and fork corrections. Built-in providers use Chat SDK. Slack, Telegram, and send-only Matrix routes use the bundled notifier subprocess. A command-enabled Matrix provider uses one persistent subprocess for encrypted sync and outbound delivery. The subprocess holds the exclusive device lock for its sync and encryption state. Custom scripts receive a destination, delivery ID, and rendered message as arguments and return a delivery result. [18]

Slack and Telegram receive authenticated webhooks. Matrix receives commands through sync in encrypted rooms. The core checks the provider, destination, and owner ID before applying a command. Slack also checks the workspace. Typed commands, bot mentions, and alert actions share the same command handler. An alert action resolves to the original delivery on that provider and destination. The core commits each acknowledgment command’s outcome with its provider event ID and returns the recorded outcome on redelivery.

## Related docs

- [Writing invariants](writing-invariants.md) covers computations, runtime selection, and migration handling.
- [Operations](operations.md) covers startup, recovery, and configuration.
- [Core database growth](implementation/core-database-growth.md) records local measurements and the evidence retention dependencies.

[12]: https://paritytech.github.io/json-rpc-interface-spec/api/chainHead_v1_follow.html "Best heads, finality, and block pins"
[13]: https://paritytech.github.io/json-rpc-interface-spec/api/chainHead_v1_storage.html "Exact reads and prefix enumeration"
[14]: https://mobx.js.org/reactions.html "MobX reaction scheduling, errors, and disposal"
[17]: https://mobx.js.org/intercept-and-observe.html "observe does not respect transactions"
[18]: https://chat-sdk.dev/docs/create-chat-sdk "Chat SDK adapter catalog"
