# Architecture

This document specifies the V1 architecture for `agent-fellow`. See the [implementation plan](v1-implementation-plan.md) for the rollout and verification criteria.

## Goal and architectural decisions

Build an independently operated Bun/TypeScript service that monitors current finalized blockchain state, evaluates reactive invariants, and executes owner-configured notifications and Fellowship Pause-track proposal/voting actions through a restricted proxy.

The monitor maintains a complete local state replica. It consumes RPC state changes; it does not execute the runtime itself.

Decisions:

- Use MobX core for reactivity, with focused incremental collection helpers.
- Use `bun:sqlite` through Drizzle ORM; use Drizzle Kit for local database migrations.
- Download the entire current blockchain state, including child storage.
- Run one monitor subprocess per chain; share raw state, decoded views, and computations across its invariants.
- Maintain the persisted snapshot continuously as accepted state transitions arrive.
- Keep reactive graphs and intermediate computation caches in memory; rebuild them from local state after restart.
- Treat the configured RPC as authoritative.
- Prioritize the latest finalized state. Missing historical blocks are acceptable.
- Recover using a checkpoint-to-latest diff when possible; otherwise download a new complete snapshot.
- Make invariants explicitly aware of runtime versions, storage layouts, and migration phases.
- Support temporary deferral of individual invariants during multi-block migrations.

V1 includes reactive checks, executable checks, persistent incidents/actions, proxy governance, and notifications. Off-chain coordination between operators remains outside V1. Owner scripts may use external analysis tools; the core remains deterministic.

## Process model and ownership

The core service owns configuration, subprocess supervision, incidents, rules, signing, governance, and delivery records.

Each chain monitor owns:

- One RPC connection/session abstraction.
- One complete in-memory raw-state store.
- One rolling SQLite snapshot.
- Shared decoded storage views and reactive collections.
- All configured reactive invariant instances for that chain.
- A durable result outbox.

Use `data/agent.sqlite` for core records and `data/chains/<genesis-hash>/state.sqlite` for each monitored chain. Identify chains by genesis hash, with names used only as labels.

Governance-only connections do not require full-state replication. Ordinary owner-written executable checks remain subprocesses with their own configured schedules.

Use Pino for structured logs. Monitor stdout carries protocol messages; monitor logs go to stderr.

## Chain access and complete state replication

### Domain contracts

The following interfaces describe the proposed application SDK, not existing PAPI APIs.

```ts
type Hex = `0x${string}`;

type StorageAddress = {
  childTrie: Hex | null;
  key: Hex;
};

type StorageEntry = StorageAddress & {
  value: Uint8Array;
};

type StorageChange = StorageAddress & {
  value: Uint8Array | null; // null means deletion; empty bytes are a value.
};

type BlockRef = {
  number: number;
  hash: Hex;
  parentHash: Hex;
  stateRoot: Hex;
};

type StateTransition = {
  from: BlockRef;
  to: BlockRef;
  changes: readonly StorageChange[];
};

interface StateSource {
  getGenesisHash(): Promise<Hex>;
  getFinalizedHead(): Promise<BlockRef>;
  finalizedHeads(signal: AbortSignal): AsyncIterable<BlockRef>;
  snapshot(block: BlockRef, signal: AbortSignal): AsyncIterable<StorageEntry>;
  diff(from: BlockRef, to: BlockRef, signal: AbortSignal): Promise<DiffResult>;
  runtimeAt(block: BlockRef): Promise<RuntimeDescriptor>;
  close(): Promise<void>;
}

type DiffResult =
  | { kind: "complete"; transition: StateTransition }
  | { kind: "unavailable"; reason: string }
  | { kind: "retryable-error"; reason: string };
```

Adapt PAPI's observable subscriptions at this boundary. Use PAPI metadata/codec tooling instead of implementing SCALE decoding.

### Snapshot and diff transport

Use finalized-head notifications to drive synchronization. A provider may supply complete live diffs directly; otherwise request a diff for each selected target.

`archive_v1_storageDiff` supports an explicit ancestor `previousHash`, allowing a direct comparison between the stored checkpoint and a later finalized state. It streams one requested comparison, ending with `storageDiffDone`; it is not itself a subscription to all future state changes. [12]

Support available snapshot enumeration through `archive_v1_storage` or compatible pinned-state storage APIs. Validate actual endpoint capabilities during integration. Complete historical retention is not required: the service needs a reliable current-state snapshot and a way to obtain changes while the relevant endpoint states remain accessible.

### Child storage

Main-trie enumeration contains child-trie root references, not all child contents. Discover child storage and fetch its entries at the same snapshot block. The specification documents roots under `:child_storage:`. [13]

For each transition:

- Fetch the complete main-trie diff.
- Compare child-root references against the current replica.
- Fetch diffs for changed existing child tries.
- Fetch complete contents for new child tries.
- Remove all local entries belonging to deleted child tries.
- Treat the combined result as one state transition.

If a required component cannot be obtained completely, recover through a new snapshot rather than applying partial state.

### Validation

Trust RPC-provided state and finality. Validate chain identity, the exact source/target hashes, operation completion, binary values, and supported storage coverage.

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

For an ordinary transition, commit raw upserts/deletes, the checkpoint, migration observations, and result outbox entries in one synchronous transaction. Persist any metadata referenced by the checkpoint before, or within, this transaction; apply the same rule to snapshot activation.

For a new full snapshot, import into an inactive generation. Switch the active generation and checkpoint only after the import and initial evaluation finish. Preserve the outbox across generation changes. Delete obsolete state generations in bounded batches afterward.

A crash during download leaves the previous generation intact. A crash during activation leaves either the old or new generation active, never a mixture.

Use WAL and `synchronous=FULL` initially. Stream restoration instead of loading all rows into a second temporary array. Budget temporary disk space for both generations and the WAL.

### Persistence boundary

Persist raw state, metadata, checkpoints, operational records, and pending results. Keep decoded values, MobX graphs, and per-entry contributions in memory.

Rebuild computation caches after restart. Do not serialize TypeScript closures or claim that persisted raw state preserves in-memory computation caches.

## Atomic transition processing

MobX actions delay reactions until the outer action completes, but a chain of custom incremental operators still needs an explicit settlement boundary. `observe()` ignores transactions, so it must not publish check results. [14], [17]

For each complete transition:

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

## Results, core rules, and governance

### Reliable monitor protocol

Use versioned NDJSON over stdout/stdin. Monitor messages include health, results, metrics, and heartbeat; core messages include acknowledgements and shutdown.

A result contains a stable ID, chain genesis hash, block hash/number, check ID/revision, branch/runtime identity, and outcome. Derive IDs from chain/check/revision/block identity and relevant semantic configuration.

The monitor persists results before sending. The core records a result and its planned actions atomically before acknowledging it. Unacknowledged results are resent. When a duplicate ID is already durably recorded, acknowledge it again without recreating actions. Acknowledgement permits outbox cleanup.

This provides at-least-once delivery. Old queued results remain useful history, but governance requires a current, sufficiently fresh, supported evaluated result. Revalidate action eligibility before signing; discard superseded pending actions.

### Core behavior

Persist check outcomes, incidents, action attempts, referendum IDs, votes, and notification status in the core database.

Rules map an evaluated warning/error to configured actions. Deduplicate by ongoing incident, not just block. Keep notification retries independent from governance retries.

The governance executor:

- Constructs only owner-configured Pause-track actions.
- Looks for an equivalent existing referendum before creating one.
- Submits any required proposal/preimage and then votes as authorized.
- Uses a restricted proxy; keeps the primary Fellowship key outside the service.
- Verifies finalization and the inner proxy-call outcome.
- Reconciles uncertain submissions before retrying.

Validate track identifiers, proposal requirements, proxy filters, fees, and deposits against the intended governance runtime. No script message becomes executable transaction instructions.

### Executable checks and notifications

Executable checks receive chain identity and a fixed finalized block hash/number as JSON on stdin. Preserve `ok`, `warning`, and `error` results, with separate execution failures for timeouts, crashes, or malformed output.

Spawn argument arrays with explicit environments, timeouts, and bounded output. Exclude signing secrets; use `--no-env-file` for Bun subprocesses. These controls prevent accidental inheritance, not malicious owner-code access.

Keep replaceable notification scripts. Bundle Chat SDK with existing Telegram, Slack, and Beeper Matrix adapters. Preserve durable Matrix session/encryption state and serialize notifier access. Verify initialization, delivery, and clean shutdown under Bun. [18]

## Related docs

- [Writing invariants](writing-invariants.md) covers computations, runtime selection, and migration handling.
- [Operations](operations.md) covers startup, recovery, and configuration.

[12]: https://paritytech.github.io/json-rpc-interface-spec/api/archive_v1_storageDiff.html "State-diff RPC specification"
[13]: https://paritytech.github.io/json-rpc-interface-spec/api/archive_v1_storage.html "Snapshot enumeration and child storage"
[14]: https://mobx.js.org/reactions.html "MobX reaction scheduling, errors, and disposal"
[17]: https://mobx.js.org/intercept-and-observe.html "observe does not respect transactions"
[18]: https://chat-sdk.dev/docs/create-chat-sdk "Chat SDK adapter catalog"
