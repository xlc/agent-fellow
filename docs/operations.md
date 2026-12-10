# Operations

This document describes the stock full-node setup and the planned V1 operating model for `agent-fellow`.

## Running the full nodes

Run from the repository root.

```sh
docker compose -f deploy/compose.yaml up -d asset-hub-polkadot
docker compose -f deploy/compose.yaml ps
```

Compose starts the shared Polkadot relay node with Asset Hub. To run every configured chain, omit the service name from the startup command. Wait for the relevant services to report `healthy`.

The stock nodes supply best-head events, main-trie writes, and reads for recovery. Attach the monitor to `agent-fellow-rpc` and connect to `ws://<service-name>:9944`. All five services enable `--rpc-methods=unsafe` for wildcard `state_subscribeStorage`. RPC access is controlled by membership in the trusted Docker network, and no RPC ports are published to the host.

All nodes use warp sync and ParityDB. State and block pruning use the same block count for each chain, targeting about 12 hours at its usual cadence. The relay and Asset Hub use 256 MiB trie caches. Coretime, People, and Collectives use 128 MiB.

In one live run, 45 Asset Hub best heads arrived about 1.98 seconds apart at the median. Account changes were applied in 1.12 ms at the median and 9.56 ms at the maximum across seven changed blocks. Net account recovery took 44 ms across three blocks and 60 ms across 15 blocks. These timings cover storage feed and account updates. The full monitor and local delivery measurements follow below. Asset Hub reached readiness from empty volumes in 33 minutes 32 seconds.

### Measure incremental accounting work

Run `bun run bench:issuance` from the repository root. Pass account counts to change the default 1,000 and 10,000. The synthetic balance map uses seed 1701 and the production reactive storage and settlement code. Each timed phase is followed by an independent full calculation and a check of the exact number of recomputed contributions.

With Bun 1.4.4 on macOS arm64, changing 16 accounts recomputed 16 contributions at both sizes. An unrelated write recomputed zero. Changing an input read by every eighth account recomputed 125 and 1,250 contributions. The output also reports elapsed milliseconds, decoder calls and process RSS for each phase. Use a deployment-host replication run to measure RPC, SQLite and end-to-end block latency. [Synthetic benchmark](../benchmarks/issuance.ts)

### Measure file-backed replication

Run `bun run bench:replication [accounts] [heads]`. The default workload uses 2,000 one-byte balances, 20 transitions and seed 1701. The production writer uses a temporary SQLite database and an in-process RPC fixture. The benchmark compares every committed raw row and the emitted sum against the selected block's own data. Its JSON output includes page reads, combined pin and storage preparation time, decoder and projection callback time, the SQLite checkpoint commit, remaining settlement overhead and file sizes. Snapshot preparation includes the staging writes. [Replication benchmark](../benchmarks/replication.ts)

On macOS arm64 with Bun 1.4.4, cold activation took 25.57 ms. Nine changed feed heads averaged 0.76 ms and nine unchanged heads averaged 0.55 ms. The missing-feed sample took 255.45 ms including the configured feed wait. The sibling replacement took 15.66 ms. The 20 warm transitions averaged 14.14 ms. This synthetic workload has no independent block clock. Compare observed head intervals and delivery latency separately on the deployment host.

### Measure monitor restarts

Run `bun run bench:restart [accounts]`. Four production monitor subprocesses use the same temporary SQLite database and loopback RPC source. The benchmark checks every cached balance, the evaluated total, the active generation and the IDs of unacknowledged results replayed before readiness. It reports elapsed time from process launch, the first replay time, peak process RSS, WAL bytes at readiness and database bytes after clean shutdown. [Restart benchmark](../benchmarks/restart.ts)

With 2,000 accounts on macOS arm64 and Bun 1.4.4, cold readiness took 131 ms, warm readiness 105 ms, catch-up across two missed heads 106 ms and generation rebuild 117 ms. Each warm process replayed its first pending monitor result within 71 ms. Rebuild replayed all three earlier results, acknowledged them and ended with an empty outbox. These are single samples from a local synthetic workload.

Run `bun run bench:live-restart <trusted-ws-url>` to measure the full migration-health and native issuance watch set. Four monitor subprocesses share one disposable directory. Each restart verifies and acknowledges the previous process’s pending frames in order. The harness checks the first new block after an eight-second outage, removes a rollback edge with the writer stopped to force a rebuild and independently scans the balances at each ready hash. [Live restart benchmark](../benchmarks/live-restart.ts)

On the private `stable2611` Asset Hub node with runtime 2007000, Linux arm64 and Bun 1.4.4, the four-CPU monitor container had a 7 GiB memory limit.

| Start | First fresh block | Ready block | Launch to ready | Replayed frames | WAL bytes at readiness | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| cold | 24,223,423 | 24,223,445 | 44.37 s | 0 | 4,548,512 | 1.88 GiB |
| warm | 24,223,445 | 24,223,461 | 36.52 s | 46 | 1,804,592 | 3.28 GiB |
| catch-up | 24,223,465 | 24,223,496 | 68.76 s | 34 | 2,463,792 | 3.87 GiB |
| rebuild | 24,223,496 | 24,223,518 | 44.37 s | 64 | 4,552,632 | 1.90 GiB |

First replay took 64 ms on warm restart, 107 ms after the outage and 67 ms on rebuild. The warm and catch-up runs retained the original generation. The rebuild activated a new generation and the stopped database occupied 1,420,955,648 bytes, including space allocated to the earlier generation. Allow space for both generations during rebuild.

### Measure fixed-cardinality retention

Run `bun run bench:retention 4096 16000` on a host with `ps`. One production monitor receives a trusted one-key update per synthetic block with finality advanced every eight blocks. The harness checks each result against a fresh sum of all 4,096 balances. It samples the separate monitor process after finalized rollback rows, retractable results and acknowledged outbox frames have been reclaimed. [Retention benchmark](../benchmarks/retention.ts)

On macOS arm64 with Bun 1.4.4, all 16,000 updates matched. The stopped database occupied 548,864 bytes. Each checkpoint sample retained 4,096 raw rows and zero undo, transition, retractable-result and outbox rows. Peak RSS was 252,919,808 bytes. Resident memory rose during the accelerated run and was 252,739,584 bytes after five idle seconds. Use the checkpoint samples to compare allocator behavior and WAL reuse on the deployment host.

### Measure the live Asset Hub monitor

Run `bun run bench:live <trusted-ws-url> full 12` from the checkout on the private RPC network. The command starts the shipped monitor with an empty temporary database, subscribes to the verified feed and samples consecutive heads after catch-up. Timing starts when the monitor observes the head and ends when the benchmark reads the last configured check’s result from the monitor’s output. The monitor has committed its checkpoint and outbox by then. After timing, it verifies the parent hash across every sampled interval. A full run independently enumerates every account at the final sample hash and checks the reported issuance, free-plus-reserved sum and signed difference. Use `controls` to measure only migration health. [Live benchmark](../benchmarks/live-monitor.ts) · [Independent scan](../benchmarks/verify-issuance.ts)

On 10 December 2026 UTC, Linux arm64 with Bun 1.4.4 and monitor revision `78a9c0a` reached readiness in 45.70 seconds at block 24,222,362. The private `stable2611` Asset Hub node used runtime `statemint/2007000`. The monitor container had four CPUs and a 7 GiB memory limit. The run used 1,000 keys per snapshot page, four parallel value reads, a 128-head buffer and a 240-second evaluation deadline. Both shipped invariants ran. Across 12 consecutive post-readiness intervals ending at block 24,222,375, the benchmark received the issuance result a mean of 16.92 ms after head observation, with a maximum of 34 ms. Mean observed block interval was 2,004.50 ms. Peak monitor RSS was 1.87 GiB. The stopped SQLite database occupied 710,848,512 bytes.

At block `0x66e2ec45536a84d8f4fd311a13592bd2db2f74cdef9a9f1d906636abfeefead8`, the independent scan decoded 1,957,862 accounts. Free and reserved totals were 7,561,630,512,577,775,563 and 9,598,842,756,361,076,264 plancks. Their sum and the reported issuance of 17,160,468,127,457,473,951 plancks matched the monitor. The signed difference was again −5,141,481,377,876 plancks.

Run `bun run bench:live <trusted-ws-url> full 3 feed-gap` or replace `feed-gap` with `overflow`. After cold startup, the harness withholds one real block’s writes from the monitor. For overflow it temporarily sets the pending-head capacity to two until the monitor discards the interrupted scan. Both runs use the production writer, collect three further consecutive head intervals after recovery, and compare the last result with an independent scan. [Fault injection](../benchmarks/recovery-monitor.ts)

| Fault on the private Asset Hub node | Return to current best | Peak monitor RSS | Post-recovery verification |
| --- | --- | --- | --- |
| Missing feed at 24,222,932 | 28.39 s, ready at 24,222,945 | 2,895,147,008 bytes | 1,957,894 accounts at 24,222,949, mean result latency 10 ms |
| Two-head queue overflow after 24,222,995 | 72.83 s, ready at 24,223,029 | 4,181,770,240 bytes | 1,957,901 accounts at 24,223,033, mean result latency 11 ms |

The overflow record advances directly from 24,222,995 to 24,222,999. Both final scans reproduced the signed issuance difference of −5,141,481,377,876 plancks. Both samples used the same 4 CPU and 7 GiB limits as the steady-state run. [Missing-feed final block](https://assethub-polkadot.subscan.io/block/0xf888df723c75e5d7debd59511a7af431bb27e54269d68a54eb4bdc0edd0b4b43) · [Overflow final block](https://assethub-polkadot.subscan.io/block/0x20495a51d2dd2dc5e0022869494de94a5069aa51398d6327e43675948b1c3254)

### Measure provisional alert and correction delivery

Run `bun run bench:delivery [fork-pairs]`. The service processes each violating head and its healthy sibling using separate monitor, core and local notifier processes. The benchmark measures from each head’s recorded observation time to the committed successful delivery receipt, verifies the correction references the original delivery and holds finality until both receipts exist. [Delivery benchmark](../benchmarks/delivery.ts)

On macOS arm64 with Bun 1.4.4, 12 alerts and 12 corrections completed with zero failed attempts over a 552 ms sample window. Alert latency was 16 ms at p50 and 19 ms at p95. Correction latency was 17 ms at p50 and 19 ms at p95. Both maxima were 19 ms. These measurements cover the local notifier.

### Verify the chain adapter

From the trusted RPC network, compare pinned snapshots, feed updates, and reconnect recovery with independent RPC reads.

```sh
bun tests/chain/live.ts <private-asset-hub-ws-url> <expected-genesis-hash>
```

The probe explicitly enables trusted stock-node feed coverage. The adapter defaults to pinned reconciliation until that capability is verified.

On 2026-12-10 the stock `stable2611` node (`1.26.0-ab6dc25243a`, runtime `2007000`) matched independent reads for 7,663 account entries and `Timestamp.Now` across three feed-applied heads, a skipped feed update, and a reconnect. Exact and paged reads also matched on a populated child trie. A separate raw `System.Account` scan streamed 1,957,464 rows in 31.5 seconds at block `0xf39cfc9e0588dce32573d8e251e6eaceb3f1e632d078aac86abba4d361636f89` using 512 keys per page.

### Asset Hub accounting verification

At finalized block 24,216,168 (`0xfe20cf39964872059c525c9de86eac46f7feebf4121b89e6ebf546d8ae74592c`), the installed code hash matched the published Asset Hub Polkadot 2.7.0 build. The release uses System as the balance account store. Its multi-block migration tuple is empty, the on-chain cursor was absent, and `System.LastRuntimeUpgrade` identified `statemint` spec version 2007000. [Release and code hash](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.7.0) · [Runtime configuration](https://github.com/polkadot-fellows/runtimes/blob/cec3194db707123041a20ad9105987cf7eec1971/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs) · [Migration configuration](https://github.com/polkadot-fellows/runtimes/blob/cec3194db707123041a20ad9105987cf7eec1971/system-parachains/asset-hubs/asset-hub-polkadot/src/migrations.rs)

A direct paged enumeration at that hash decoded 1,957,538 `System.Account` values. Total free was 7,560,570,740,884,641,445 plancks and total reserved was 9,599,677,921,542,342,030. `Balances.TotalIssuance` was 17,160,243,520,945,605,599 plancks, giving a signed difference of −5,141,481,377,876. Inactive issuance was 303,713,327,004,629,910 plancks.

The `total-issuance` module evaluates this verified runtime after migration checks pass. It compares reported issuance with the sum of free and reserved account balances and passes when the absolute difference is strictly below 1,000 DOT. The observed difference of about 514.148 DOT falls within that tolerance. A new runtime requires verification that `System.Account` still holds the native balances before its code hash can be accepted.

The separate `migration-health` module checks the applied upgrade marker and FRAME cursor. A stuck cursor yields a migration error. Clearing an observed unresolved cursor leaves its completion unknown.

The deployed runtime lockfile pins `pallet-balances` 52.0.0. Its account total is free plus reserved. Holds update reserved, and freezes constrain spending against an existing total. Inactive issuance is subtracted when computing *active* issuance. These values supply no additional positive account term for this comparison. The pallet also permits a privileged issuance adjustment and emits `TotalIssuanceForced { old, new }`. [Runtime lockfile](https://github.com/polkadot-fellows/runtimes/blob/cec3194db707123041a20ad9105987cf7eec1971/Cargo.lock#L10880-L10883) · [Account total](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/balances/src/types.rs#L157-L159) · [Active issuance, freezes and holds](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/balances/src/impl_fungible.rs) · [Explicit issuance adjustment](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/balances/src/lib.rs#L851-L870)

Statescan’s Asset Hub event index returned zero matching adjustments from genesis through block 24,216,168. A control query returned the known `Balances.Rescinded` event at block 10,258,666. [Adjustment query](https://ahp-api.statescan.io/events?time_dimension=block&block_start=0&block_end=24216168&section=balances&method=TotalIssuanceForced&page=0&page_size=20) · [Control query](https://ahp-api.statescan.io/events?time_dimension=block&block_start=10258666&block_end=10258666&section=balances&method=Rescinded&page=0&page_size=2)

The difference was zero on both sides of the upgrade to Statemint spec 9270 at block 2,114,855. It was −24,342,444,294 plancks on both sides of the upgrade to spec 9290 at block 2,365,068. A search using 49 full snapshots localized that net change to the four adjacent-block comparisons below. The Polkadot and Selvage archives agreed on all four. Intervals with equal endpoint differences could contain offsetting changes. [First upgrade](https://assethub-polkadot.subscan.io/block/2114855) · [Second upgrade](https://assethub-polkadot.subscan.io/block/2365068)

| Asset Hub block | Change in reported issuance (plancks) | Change in free plus reserved (plancks) | Change in difference (plancks) |
| --- | ---: | ---: | ---: |
| [2,271,721](https://assethub-polkadot.subscan.io/block/0xdfd53243c5564a80b3f9bfb7b279c5426c6ba96da9c28ef1caad9bdbe314d924) | −9,873,797,725 | −20,381,897 | −9,853,415,828 |
| [2,271,729](https://assethub-polkadot.subscan.io/block/0x49a501383aef6bd748066e31ff98c8442bffc192856df5b835f195086c3deca4) | −9,853,415,828 | −20,381,897 | −9,833,033,931 |
| [2,271,862](https://assethub-polkadot.subscan.io/block/0xeeac9950b071aff9b6c29b46097c70043d605890e79825bfbced04a1c8d7f453) | −2,735,611,365 | −20,281,897 | −2,715,329,468 |
| [2,292,740](https://assethub-polkadot.subscan.io/block/0xcfc2b77b64a6717097531eea5918f1a62140addfbd02ab5bb17ab251933ab404) | −1,960,946,964 | −20,281,897 | −1,940,665,067 |

At each of the four blocks, only the fee payer’s free plus reserved balance changed. Archive reads of every account at the block and its parent matched the single `TransactionFeePaid` event exactly. All four tips were zero. The fees explain the account changes in the table and leave the full 24,342,444,294-planck decrease in the difference unexplained. At the first block, the comparison covered 107 accounts. The signed difference was zero at the parent, where reported issuance equaled free plus reserved at 29,343,574,262,312 plancks. The separate `Balances.Account` storage prefix was empty on both sides. The tagged runtime configures System as its account store. [Parent state](https://assethub-polkadot.subscan.io/block/0xbfc031728b2e500d54e4f6679187641704490b4e93e1fc18c263dfbe801a79a8) · [Statemint account configuration](https://github.com/paritytech/cumulus/blob/v0.9.270/parachains/runtimes/assets/statemint/src/lib.rs#L213-L223)

The historical Asset Hub migrator recorded the checking-account balance and total issuance before migration. Its closing adjustment used the merged checking balance plus the amount kept on the relay, less the two recorded starting values. The checking account itself is already included in the account scan. To attribute a historical difference, compare pinned balances and issuance on both sides of the relevant migration and issuance-adjustment events. The deployment node retains 21,600 blocks of Asset Hub state. [Migration accounting](https://github.com/polkadot-fellows/runtimes/blob/v2.0.1/pallets/ah-migrator/src/account.rs#L188-L241)

At migration start on 4 November 2025, Asset Hub recorded a checking balance of 100,000,000 plancks and issuance of 113,033,776,686,870,884. The relay’s `RcMigrator.MigratedBalanceConsumed` event recorded 1,501,341,471,836,081 plancks kept. Immediately before the closing adjustment the checking balance was 114,016,259,272,793,259. Applying the migration formula gives 2,483,823,957,758,456 plancks, exactly the free balance recorded by `Balances.BalanceSet` at block 10,258,666. Reserved was zero on both sides. [Migration start](https://assethub-polkadot.subscan.io/block/0xc2af54224f2f9720cf0e6a4b6d52d96be222edc6d7d1dfe72e18ca65f8c1398e) · [Relay settlement](https://polkadot.subscan.io/block/0x1a63d8d842ca88f54d9efac052a250cd1bbd1f8409ac34e963c40d3b590054cc)

At that closing block, `Balances.Rescinded` recorded 111,532,435,315,034,803 plancks. Reported issuance fell from 16,446,505,593,694,148,637 to 16,334,973,158,379,113,834, matching the decrease in the checking balance. The only other Balances event was a transfer of 1,142,055 plancks. Pinned reads of its sender and recipient show equal and opposite changes in free plus reserved. Together the three accounts named in the events explain the full issuance movement. [Pre-adjustment state](https://assethub-polkadot.subscan.io/block/0xcef46db064c3ce0009dddca0583061659ecbc78006c6f9cc6672871aaa64944d) · [Settlement block and events](https://assethub-polkadot.subscan.io/block/0xd8609cf701f472dffdd2f6265f302291f3ecc52df175c6464214292d803fdc68)

Full scans of `System.Account` found the same signed difference at the start and finish of the migration. All amounts below are in plancks. The difference is reported issuance minus free and reserved balances.

| Asset Hub block | Accounts | Free | Reserved | Reported issuance | Difference |
| --- | ---: | ---: | ---: | ---: | ---: |
| [10,254,470 · migration started](https://assethub-polkadot.subscan.io/block/0xc2af54224f2f9720cf0e6a4b6d52d96be222edc6d7d1dfe72e18ca65f8c1398e) | 3,435,197 | 112,744,640,852,177,635 | 294,437,104,333,331 | 113,033,776,686,870,884 | −5,301,269,640,082 |
| [10,259,208 · migration finished](https://assethub-polkadot.subscan.io/block/0x526b3c3ec9a92f9c701565971f77f36ec9890b2eaf3e84f86ddbe21be43f1e3b) | 3,794,210 | 7,270,005,352,817,557,492 | 9,064,973,106,427,795,401 | 16,334,973,157,975,712,811 | −5,301,269,640,082 |

Each scan exhausted the account prefix at the pinned hash. The Polkadot and Selvage public archives agreed on both block hashes, metadata and 64 sampled account keys and values per block. The Polkadot archive also confirmed the reported issuance and the end of each scan. By block 24,216,168 the signed difference had increased by 159,788,262,206 plancks. The endpoints establish the net changes across those intervals. Identifying the individual operations requires finer historical evidence.

To audit another retained hash, run `bun benchmarks/verify-issuance.ts <archive-ws> <block-hash>`. The scanner checks chain identity, uses that block’s metadata and applies the tolerance to the scanned totals. Supply the monitor’s evaluated outcome as JSON in the third argument to compare the status and accounting details. Each standalone run has a 15-minute deadline. For a large historical snapshot, add `--checkpoint /path/to/issuance-audit.sqlite` to save the cursor and sums after each complete page. Repeat the command with the same audit database and block hash to resume. Only a final `scanned` or `verified` record reports the complete result.

## Startup, recovery, and latest-state behavior

### Cold start

1. Connect, verify genesis hash and required capabilities, and follow best heads and finality. Start the storage-change feed before selecting the snapshot block.
2. Select a best block B, record its finalized ancestor, and pin B for the complete download.
3. Resolve the runtime and the storage declarations needed for runtime selection, migration detection, and active invariants. Fetch exact keys and enumerate the declared main-trie prefixes into an inactive database generation in bounded batches.
4. Load the completed generation into memory.
5. Resolve its runtime and migration context, build supported invariants, and calculate initial outcomes.
6. Reconcile with the latest best head and establish a rollback path to its finalized ancestor.
7. Atomically activate the generation and publish the initial results for the selected best head.

Track the latest best head and bound the buffer of writes while downloading. If B is orphaned, reconcile pinned state onto the replacement branch or restart at a newer best block when the snapshot is incomplete.

### Warm start

Open the database, validate its chain identity and local schema, and restore the applied best head, finalized boundary, and undo history. Rebuild invariant graphs and reconcile with the latest best head. Update the branch status of previously reported violations whose blocks were orphaned during downtime.

Warm startup avoids the network snapshot download. Large aggregates still require an initial O(M) calculation over their M relevant entries.

### Recovery after gaps or lag

Use complete buffered writes when available. For a fork, find the common ancestor, reverse orphaned writes, then apply the replacement branch. If any writes are missing, reconcile the cache against the pinned latest best state. Reread all declared exact keys and enumerate every declared prefix at that hash. Apply additions and deletions and advance the checkpoint only after all reads complete.

Rebuild the declared coverage from the latest best state when the checkpoint is unavailable or rebuilding is cheaper. Preserve the previous durable generation until activation. Keep a recoverable finalized baseline when a gap is represented by a single net transition. When finality passes into that interval, rebase on pinned finalized state before pruning undo data needed to recover the best branch.

Record the source and target of skipped intervals for diagnostics. The service promises assessment of the states it actually observes, not detection of every transient historical violation.

Set `monitor.limits.evaluationTimeoutMs` for the wall-clock deadline of one evaluation and `monitor.limits.maxBufferedHeads` for the number of queued best heads. The defaults are 120,000 ms and eight heads. An occasional run can take several block intervals. While it runs, keep a small buffer of best-head updates and their available writes. On the same branch, finish the pinned evaluation and process buffered heads in order. On a fork, reconcile to the replacement branch.

When the buffer fills and another head arrives, discard stale unfinished work and queued heads. Start fresh at the latest best hash, reconciling from the last durable checkpoint. A timeout or discarded run must never publish a partial result. Previously committed violations keep their block hashes and delivery history.

V1 assumes that average processing time per block is shorter than the chain’s average block interval. Verify this on a representative workload before deployment. A failed benchmark calls for fixing the bot.

Migration detection and invariant selection must work from current state even when all migration events were missed.

## Configuration surface

Start the service with `bun run start --config ./config.ts`. Relative paths
passed to `--config` start from the directory you run the command in. Relative
paths inside the file, including the data directory, invariant modules, and
command entries and working directories, start from the config file's directory.

The [example configuration](../config.example.ts) uses the Polkadot Asset Hub and Collectives genesis hashes and their Compose RPC endpoints. Set the notification destination and credentials for your deployment. The example routes issuance errors, migration stalls (warning), and a stuck cursor (error) to notifications. Governance permissions are disabled.

Configure:

- Chain labels, expected genesis hashes, full-node RPC endpoints, and connection/retry limits. Each monitored chain restarts its child after a failed session using exponential backoff up to `retry.maxDelayMs`. A ready checkpoint resets the failure count. Exhausting the retry count stops that monitor until the service restarts. The Compose parachain nodes share one Polkadot relay RPC.
- Invariant modules, supported runtime profiles, and semantic settings.
- Database directory, snapshot batch limits, fetch concurrency, and retention.
- Freshness requirements for automated actions.
- Migration-specific progress expectations where supported.
- Explicit proposal/vote permissions, the public `governance.proxyFor` account, and `governance.signer.secretEnv` for live signing.
- Notification command, destination, credentials, and delivery retry settings.
- Executable check commands, intervals in milliseconds, and explicit environments. Each check starts on a pinned best block and skips ticks while running. Set its `revision` when changing the script (default `1`). The core persists the result and verifies its branch before allowing an alert. After restart, the core rechecks prior provisional results and sends fork corrections to the original destinations. Changing a route applies to newly classified results.
- [Governance dry-run mode](#export-unsigned-governance-transactions).

Best-head evaluation, declared storage coverage, persistent checkpoints, one monitor per chain, and fork recovery are the baseline behavior. Invariants own their runtime compatibility and migration semantics.

### Export unsigned governance transactions

Start the service with `bun run start --config ./config.ts --dry-run` and capture stdout. The flag enables dry-run even when the file sets `dryRun: false`. Without the flag, the service uses the configuration, which defaults to dry-run. Enable the proposal and vote permissions that the rule needs and set `governance.proxyFor` to the public Fellowship member account. The service can omit `governance.signer` entirely.

When a fresh accounting violation and a verified target adapter produce an eligible transaction, stdout receives a JSON line with `kind: "unsigned-governance-transaction"`. It includes the target chain genesis, the target block hash used to prepare the call, the proxied account, the operation, the SCALE `callData`, and the `unsignedExtrinsic`. The operator can review the call against current chain state and import `callData` into a signing tool for that chain. Sign with the authorized delegate, using the current nonce and runtime. The bare `unsignedExtrinsic` is for inspection or import. Governance calls require a signature before submission.

The core suppresses repeated exports of the same transaction while the action remains eligible. If the operator submits it independently, the core can discover the finalized state and emit the next eligible step, such as a vote. The core defers export while an earlier live attempt for the same action is unresolved. Dry-run creates no signing attempt and broadcasts no transactions. Notifications and read-only reconciliation of earlier live attempts still run.

The shipped service reports `no-verified-runtime-adapter` for a matching Pause action until the live Pause adapter is registered. Fixture adapters exercise unsigned export without enabling a live target.

### Configure alert repetition

Set `repeat` on a rule's `notify` action. The rule's `status` selects the severity. Omit `repeat` or set `{ kind: "once" }` to send one alert per incident, route, and severity. Set `{ kind: "interval", intervalMs: 3_600_000 }` to allow one-hour reminders at that level. The example keeps migration warnings once-only and repeats stuck-migration errors hourly. [Example configuration](../config.example.ts)

The first alert at each severity can send immediately. After delivery succeeds or ends in a definitive failure, the core waits for the interval and a fresh matching result on the current branch before it queues a reminder. Pending, retrying, and uncertain deliveries block reminders at that severity. Delivery history survives restart, and fork corrections follow the original alert. Rules that target the same check, route, and severity on one chain must agree on the repeat policy.

The notification script receives a required boolean `notice.isRepeated` in the alert JSON on stdin. It is `false` for an initial alert at that level and `true` for a reminder. Retries and reconciliation preserve the value for the same delivery. Corrections use `notice.kind: "correction"`.

Use a fresh core database when upgrading from the PoC format that stored alerts without `isRepeated`.

### Send alerts to Slack and Telegram

Configure a notification command with `runtime: "bun"` and `entry: "./scripts/notify.ts"`. Use `slack:<channel ID>` with `SLACK_BOT_TOKEN` in the route's `credentialEnv`, or `telegram:<numeric chat ID>` with `TELEGRAM_BOT_TOKEN`. Telegram forum topics append `:<topic ID>`. Grant the bot access to the designated channel or chat. Retain the same notification account for corrections to earlier alerts.

The bundled notifier uses Chat SDK 4.47.0. Each invocation initializes the selected adapter and sends one bounded text message. It includes the original block, result, incident, and delivery IDs. A fork correction includes the replacement block and original delivery ID. Check text is shortened to 1,200 UTF-16 code units and rendered with literal mentions. The core stores the provider message ID and honors a rate-limit retry delay. If acceptance is uncertain, these adapters return `unknown` on reconciliation and the core retains the attempt for operator review. The local HTTP fixtures verify the posted data, receipt and error handling under Bun. Credentialed provider delivery remains to be verified. [Slack adapter](https://chat-sdk.dev/adapters/official/slack) · [Telegram adapter](https://chat-sdk.dev/adapters/official/telegram)

### Send alerts to encrypted Matrix rooms

Set the destination to `matrix:<room ID>`, for example `matrix:!ops:example.org`. Provide `MATRIX_ACCESS_TOKEN` in the route's `credentialEnv`. Pass `MATRIX_BASE_URL` and `MATRIX_STATE_DIR` through the notification command's `env`. Use an HTTPS homeserver URL and an absolute private directory under the service data directory. The notifier accepts HTTP on loopback for local fixtures. Give the bot a device-bound access token and join it to the encrypted room before starting the service.

Every route using that device must point to the same state directory and homeserver URL. The notifier looks up the token's account and device, takes the exclusive device lock, restores sync and encryption state, then waits for a server sync. A second invocation finding the device busy returns a retryable rejection. An unencrypted or unjoined room returns a permanent rejection. Preserve the latest device state during a move. When restoring an older backup after the device has sent more messages, provision a fresh device and token before resuming delivery.

Two separate Bun 1.4.4 processes in the Linux arm64 service image sent to an isolated Synapse 1.140.0 private room. The homeserver returned two distinct event IDs containing `m.room.encrypted` events with the same Megolm session and sender key. Each process issued a JSON receipt, wrote no diagnostics and exited with code zero. A plaintext room was rejected. The process-lock fixture also verifies that killing a lock owner makes the last committed checkpoint available to a new invocation. These checks used Beeper adapter 0.2.0, Matrix JS SDK 41.9.0 and IndexedDBShim 19.0.9. Reconciliation returns `unknown` for sends without a receipt. [Beeper Matrix adapter](https://github.com/beeper/chat-adapter-matrix)

### Limits and defaults

Durations are integer milliseconds from 1 to 2,147,483,647. Counts are safe integers. Positive counts start at 1. Retry counts and diagnostic retention also accept zero.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `chain.connectionTimeoutMs` | 10,000 | Deadline for connection setup and individual RPC reads. |
| `chain.retry` and `notification.retry` | 5 retries, 500 ms initial, 30,000 ms maximum | Delay doubles after each retry. The maximum must be at least the initial delay. A definitive retryable notification rejection can supply a longer minimum wait. |
| `monitor.limits.snapshotBatchSize` | 1,024 | Maximum rows in a snapshot import batch. Key pages requested from RPC are capped at 1,000. |
| `monitor.limits.fetchConcurrency` | 4 | Maximum concurrent value-page reads per prefix scan. Pages share the same pinned hash and rows are consumed in key order. |
| `monitor.limits.evaluationTimeoutMs` and `maxBufferedHeads` | 120,000 ms and 8 heads | Wall-clock budget per run and maximum queued best heads. |
| `monitor.limits.retainedSyncEvents` | 1,000 | Number of recent diagnostic synchronization events retained. |
| `freshnessMs` and `heartbeatTimeoutMs` | 30,000 and 15,000 | Maximum age of action evidence and maximum time between monitor heartbeats. |
| `invariant.migrationProgressMs` | Unset | Optional deadline for lack of observed migration progress. |
| `command.timeoutMs` and `maxOutputBytes` | 30,000 ms and 65,536 bytes | Wall-clock and output limits for each executable invocation. |

## Fork simulation

Chopsticks 1.6.5 immediately finalizes every head it emits through `chainHead_v1_follow`. For pre-finality fork tests, use Chopsticks to build blocks and serve pinned storage, and control best-head and finality events independently at the test source boundary. Keep one common finalized block, select a branch that raises an alert, then select a sibling branch and assert the correction and replacement result before advancing finality.

## Deployment and upgrades

- Keep the data directory on persistent storage. Budget space for the active state, an incoming snapshot generation, and the SQLite WAL. Reclaim obsolete generations in bounded batches after activation.
- Apply the core and monitor migrations before starting writers. Restore each monitor from its active generation and synchronize it to the latest best state before allowing automated actions.
- Use Chopsticks dry runs to exercise startup, recovery, invariant evaluation, and action eligibility. Use a verified test adapter to also exercise unsigned transaction export. Verify the chain identity, declared storage coverage, and freshness of supported results on the intended networks.
- Keep the primary Fellowship key outside the service. Validate the restricted proxy and its authorized calls against the governance runtime before enabling signing.

Use the [benchmark commands](#measure-incremental-accounting-work) to establish budgets for your host and watch set.

### Run the service

Use a deployment-specific TypeScript configuration with verified chain identities and `dataDirectory: "/var/lib/agent-fellow"`. Place it at `/opt/agent-fellow/config.ts` in either deployment. Relative invariant and executable paths resolve under that directory. Run one service per data directory.

**Compose.** Start the configured full nodes and wait for readiness. Set `AGENT_FELLOW_CONFIG` to the absolute host path of the owner configuration. The monitor service shares the private RPC network and stores its databases in the `agent-data` volume. To enable a bundled notifier, pass the route’s named environment variables to the `agent-fellow` service in a Compose override. For example, `environment: [SLACK_BOT_TOKEN]` passes the host’s bot token to the core. Include the override with a second `-f` on the Compose commands below.

```sh
docker compose -f deploy/compose.yaml up -d --build agent-fellow
docker compose -f deploy/compose.yaml logs -f agent-fellow
docker compose -f deploy/compose.yaml stop agent-fellow
```

**systemd.** Install the release, both migration sets, and its production dependencies under `/opt/agent-fellow` with root ownership. Install Bun 1.4.4 at `/usr/local/bin/bun`, point the configuration at RPC endpoints reachable from the host, and install `deploy/agent-fellow.service` in `/etc/systemd/system/`. Systemd creates the private persistent state directory for the service account. The optional root-readable `/etc/agent-fellow/environment` supplies named credentials to the core.

```sh
systemctl daemon-reload
systemctl enable --now agent-fellow.service
journalctl -u agent-fellow.service -f
systemctl stop agent-fellow.service
```

Both entries ran the shipped migration-health check against the private Asset Hub node on 10 December 2026. Compose ran as UID 1000, stopped with exit code 0, and resumed its retained generation from block 24,220,279 through 24,220,289. On Debian 12, `systemd-analyze verify` accepted the unit, the service stopped with `ExecMainStatus=0`, and the same generation advanced from block 24,220,330 to 24,220,336 after restart. These runs exercised the migration control keys with dry-run enabled.

### Check service and monitor health

A healthy node has peers and is synchronized. A running service or monitor process can still be downloading, catching up, or restoring state. Look for `Starting chain session` followed by `Chain session ready` for the same genesis and role. The first ready record for each monitor session includes its applied block hash, number and transition sequence. `Restarting session` reports the retry and backoff. `Session restart limit reached` means that chain role has stopped and needs operator attention.

Use the inspection command to compare subsequent committed results with the current monitor checkpoint. Heartbeats establish process liveness. A ready checkpoint establishes synchronization at that sequence. Automation additionally requires an evaluated accounting violation that passes the current rule, freshness and branch checks. Deferred, unsupported and execution-error outcomes remain recorded. During catch-up, already committed alerts can still be delivered. [Inspect persisted state](#inspect-persisted-state)

### Back up and restore a release

Stop the service and wait for the core, monitors and notifier processes to exit. Save the release revision, Bun version and matching owner configuration. Copy the entire data directory, including SQLite WAL and shared-memory sidecars and any notifier device state. Protect the backup with the same permissions as the original. On a Unix host, with `DATA_DIR` pointing to that directory and `BACKUP` set to a new archive path:

```sh
umask 077
tar -C "$DATA_DIR" -cpf "$BACKUP" .
```

Extract into a fresh directory accessible to the service account. Keep the backup intact when testing migrations or returning to the earlier release.

```sh
mkdir -m 700 "$RESTORED_DIR"
tar -C "$RESTORED_DIR" -xpf "$BACKUP"
bun scripts/inspect-state.ts --database "$RESTORED_DIR/agent.sqlite" --limit 10
bun scripts/inspect-state.ts --database "$RESTORED_DIR/chains/$GENESIS/state.sqlite" --limit 10
```

Start one instance of the matching release with `dataDirectory` pointing at the restored copy. Set `dryRun: true`, omit signing credentials and isolate outbound notification providers during the drill. Dry-run still dispatches notifications. Use the local fixture notifier or isolate egress at the host. Compare the restored best and finalized hashes, sequence, pending frames, and recent observations. Confirm the monitor reaches a fresh ready checkpoint. Reconcile live provider deliveries and chain submissions since the backup before enabling those destinations or signing.

For an upgrade, start the new release on a copy of the backup so each process can apply its own migrations. If migration fails, stop the new release and use the prior release with its saved configuration and backup. An interrupted snapshot resumes from the last active checkpoint and obsolete staging rows are reclaimed. If chain history needed to classify prior evidence is unavailable, restore access to the required history before treating that evidence as current.

The Linux arm64 release image at `b63cd01` completed this drill against an isolated Synapse 1.140.0 homeserver. The original service sent one encrypted provisional alert, then stopped. After copying its core database, monitor database and Matrix device directory to a fresh location, the restored service detected an offline fork and delivered a distinct encrypted correction. Its receipt referenced the original Matrix event. Both events used the same sender key and Megolm session, and the original database retained its single delivery.

The CLI integration test runs the stopped-writer copy and restart procedure with a local notifier, checks both restored databases, and verifies the original data and delivery receipts. [CLI restore drill](../tests/integration/chain.test.ts)

## Fellowship Pause support

The read-only check on 10 December 2026 found the proposed bot Pause flow unavailable on Polkadot Collectives and Asset Hub. Use the following finalized samples when comparing a later deployment.

| Chain | Finalized block | Runtime and evidence |
| --- | --- | --- |
| Polkadot Collectives | [10,303,546](https://collectives-polkadot.subscan.io/block/0xb5441c7e53bf9d68d1495e2793104beb58e18a59cbff606f4e9f4beb8ac4458d) | Genesis `0x46ee89aa2eedd13e988962630ec9fb7565964cf5023bb351f2b6b25c1b68b0b2`, spec `collectives/2007000`, code `0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332`, metadata Blake2-256 `0x4bc863accafb1cd5307c534b22ce9b04521e23d70eb69a9c47baea89ea302d00`. Decoded `FellowshipReferenda.Tracks` contains ranks 1–9, retention 11–16, promotion 21–26 and fast promotion 31–33. It has no Pause track. |
| Polkadot Asset Hub | [24,219,611](https://assethub-polkadot.subscan.io/block/0xfd4f75c34c500d055c970b7fec36ca7dc8c145541535841dcb99b31d7aec0792) | Spec `2007000` and code `0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136` match the earlier pinned issuance scan. That runtime’s metadata contains neither `KillSwitch` nor `TxPause`. |

Run `bun scripts/inspect-fellowship-referenda.ts <collectives-ws> [finalized-height] --proxy <owner> <delegate>` to read the grants for that pair. The inspector checks the pinned `Proxy.Proxies` layout and reports every matching grant. It reports an exclusive immediate type only when the delegate has exactly one grant from that owner and its delay is zero. The runtime filter determines what calls that type permits.

At the Collectives sample, `FellowshipCollective.Members` returned rank 3 for `16a357f5Sxab3V2ne4emGQvqJaCLeYpTMx3TCjnQhmJQ71DX`. Its `Proxy.Proxies` entry contained a single delegation to `13TRAXTALwNp5vApqwiE74fg8G8ypMyaF9TxRfs4RwrCwxUE`, type `Fellowship`, delay 0. These public accounts provide a lookup example. The v2.7.0 proxy filter covers Fellowship referenda, collective, core and other calls, which exceeds the planned bot permissions. A later live deployment needs its own operator-controlled delegate, verified track, enactment origin and destination call. [Runtime proxy filter](https://github.com/polkadot-fellows/runtimes/blob/cec3194db707123041a20ad9105987cf7eec1971/system-parachains/collectives/collectives-polkadot/src/lib.rs#L420-L428) · [Upstream kill-switch rollout](https://github.com/polkadot-fellows/runtimes/pull/1344)

The Asset Hub implementation merged upstream on 9 December 2026. A subsequent finalized check still found spec 2007000 on both chains, with the same code hashes as above. Asset Hub lacked the kill-switch pallet, and Collectives lacked the proposed tracks 41–43. [Asset Hub change](https://github.com/polkadot-fellows/runtimes/pull/1344) · [Asset Hub block 24,227,048](https://assethub-polkadot.subscan.io/block/0x0aabb64c8eb43920a5a751d410aa535ad4ff7d75f7e4e7bcdc37cc7a2e4dda19) · [Collectives block 10,304,799](https://collectives-polkadot.subscan.io/block/0x369bc7d191463665c03aebeb4864e40e1d2d3a1e748b80548261ca1c759dde80)

The open Collectives proposal restricts a track proxy to inline referendum submissions with the matching origin and a `PolkadotXcm.send` to Asset Hub. It also permits votes and decision deposits on an ongoing poll of that track. A stored preimage alone cannot authorize a lookup submission. Check the final filter against the owner’s call and delegate at deployment. [Proposed submission filter](https://github.com/Kanasjnr/runtimes/blob/e03769aec41b812acfef9f806e37e1063dd6833a/system-parachains/collectives/collectives-polkadot/src/lib.rs#L366-L379) · [Proposed proxy permissions](https://github.com/Kanasjnr/runtimes/blob/e03769aec41b812acfef9f806e37e1063dd6833a/system-parachains/collectives/collectives-polkadot/src/lib.rs#L453-L470)

### Inspect ongoing Fellowship referenda

Run `bun scripts/inspect-fellowship-referenda.ts <collectives-ws> [finalized-height]`. Omitting the height selects the node’s finalized tip. The command verifies the Collectives genesis and the layouts of `FellowshipReferenda.ReferendumCount` and `ReferendumInfoFor`. It reads every allocated index at the same hash, in pages of 128, and prints the ongoing polls after completing the scan. Each row includes the encoded origin, track, enactment timing and either inline call bytes or a lookup hash and length. For each lookup, the inspector reads `Preimage.PreimageFor` at the same block and reports whether the verified bytes are available. The command has a 30-second deadline. [Inspector](../scripts/inspect-fellowship-referenda.ts)

At block 10,290,584 the scan found 12 ongoing polls among 704 indices. Nine had inline calls. Referenda 682, 687 and 693 each referenced a distinct 36-byte preimage. All three stored calls matched the hash and length on their referendum. A separate enumeration of the storage keys returned the same 12 indices. Against snapshots immediately before and after referendum 703 was submitted, the selector waited for agreement. Against the submission block and its successor, it selected 703 for the matching call, track 11, origin `0x3e09` and enactment after 100 blocks. [Submission block](https://collectives-polkadot.subscan.io/block/0x124cf95ba231b8ccdfc3f00f14ab18fa7ebfb18b0f4ca2247c290c1819bd0749)

### Inspect a finalized governance extrinsic

Run `bun scripts/inspect-finalized-extrinsic.ts <retained-history-ws> <expected-genesis> <height> <extrinsic-hash>`. The node must retain the selected block body, its events and the parent’s runtime metadata. The inspector uses `chain_getBlock` and `chain_getHeader`, checks finality and the canonical header hash, locates the exact extrinsic in the block body and decodes its events using the parent block’s runtime metadata. Output contains only events in that extrinsic’s execution phase. The command has a 30-second deadline. [Inspector](../scripts/inspect-finalized-extrinsic.ts)

On restart the core checks its database for signed attempts awaiting settlement. Keep the original target genesis and RPC endpoint in the configuration so the core can read finalized history after removing a signer, a rule or its adapter. This also works in dry-run mode. A missing endpoint leaves the attempt pending until the chain is configured again. The history connection closes when the outstanding attempts settle.

A dry-run CLI restart with only the Collectives endpoint confirmed referendum 696 at block 10,255,374, extrinsic 2. The isolated database contained one test attempt referencing the archived extrinsic. It still contained one attempt after recovery. [Finalized proxy submission](https://collectives-polkadot.subscan.io/extrinsic/10255374-2)

Two finalized Collectives transactions on the existing retention track illustrate the evidence for referendum 703.

| Block and extrinsic index | Verified evidence |
| --- | --- |
| [10,290,584-2](https://collectives-polkadot.subscan.io/extrinsic/10290584-2) | The submission event contained a 36-byte inline proposal on track 11. The stored poll specified enactment after 100 blocks and a zero submission deposit. A separate decision-deposit call in the same successful batch reserved 50,000,000,000 plancks from the proposer. |
| [10,303,329-2](https://collectives-polkadot.subscan.io/extrinsic/10303329-2) | Extrinsic `0x2c284baa08a44cefe76be0ee51e28d45050d84f4d1080740d4a4d36449d81397` emitted the member’s aye vote, a successful `Proxy.ProxyExecuted`, and `System.ExtrinsicSuccess`. At its parent, the fee payer held a zero-delay Fellowship delegation for the voting account. The fee was 14,276,943 plancks. |

For referendum 696, the selected member’s proxy submitted a 36-byte inline call on track 13 at block 10,255,374, extrinsic 2. The receipt decoder matched the submission event to the stored call, origin `0x3e0b` and enactment after 100 blocks. Recovery confirmed poll 696. Changing the expected enactment to one block left the attempt unresolved. The same extrinsic placed the 50,000,000,000-planck decision deposit from the proxied member. The direct submission of referendum 703 remained unresolved when checked as a proxy attempt. [Finalized proxy submission](https://collectives-polkadot.subscan.io/extrinsic/10255374-2)

At block 10,254,153, a proxied batch submitted referendum 695 and placed its decision deposit before a later item failed. The event reader preserved the four error bytes in `Utility.BatchInterrupted` and decoded the following successful `Proxy.ProxyExecuted`. Recovery confirmed the submission from its event and stored terms. A vote claim against the same extrinsic remained unresolved because it emitted no vote. [Finalized interrupted batch](https://collectives-polkadot.subscan.io/extrinsic/10254153-2)

The 36-byte lookup call for referendum 693 first appeared between adjacent blocks 10,235,176 and 10,235,177. Extrinsic 2 emitted `Preimage.Noted` with the hash of the stored bytes. This was a direct call. The proxy preimage receipt additionally requires successful proxy dispatch in the same extrinsic. [Finalized preimage](https://collectives-polkadot.subscan.io/extrinsic/10235177-2)

Track 11 required Fellowship rank 3 in this runtime. The selected proxy owner and the member who cast the recorded vote both had rank 3 before and after block 10,303,329. At the parent block, `FellowshipCollective.Voting` had no record for either account on poll 703. At the vote block it held `Aye(1)` for the voter and remained empty for the selected proxy owner. The poll was ongoing with a decision deposit of 50,000,000,000 plancks at both hashes. The [selected-poll reader](../src/governance/fellowship-referenda.ts) verifies the call, origin, track and timing again at the selected index. Using the voter’s account, the decision was eligible to vote at the parent, waiting when the two views straddled inclusion, and already voted when both views contained the vote. A recorded deposit satisfies the presence check even when its amount is zero. Voting eligibility uses the track policy verified for the installed runtime code. The eventual Pause track needs its own verified minimum rank. [Deployed track-to-rank mapping](https://github.com/polkadot-fellows/runtimes/blob/cec3194db707123041a20ad9105987cf7eec1971/system-parachains/collectives/collectives-polkadot/src/fellowship/tracks.rs#L70-L86) · [Finalized vote block](https://collectives-polkadot.subscan.io/block/0xc11aadc1d43023cf362334b1318f66b21ea4b64e2c537c0a896c97669e3926c1)

At the earlier Collectives runtime transition, block 10,264,171 emitted `System.CodeUpdated` and installed spec 2007000. Its two extrinsics used spec 2006000 to execute. The next block’s two extrinsics used spec 2007000. A reconciliation test used a three-block mortality window spanning the upgrade. It read all three canonical bodies and classified an absent extrinsic as expired. A second test window containing the recorded proxy vote confirmed inclusion at index 2 using the [Fellowship receipt decoder](../src/governance/fellowship-receipt.ts). It requires a single outer outcome, a single proxy outcome and a vote matching the account, poll and direction. The history reader recognizes the execution metadata verified at that block. Both windows were test inputs. Check these reads again for the eventual Pause runtime and the deployment node’s recovery window. [Upgrade block](https://collectives-polkadot.subscan.io/block/0xb43d4199e0d96595e243945357facd860f550c178a74dd35e57517d9fe902003) · [First block executed by the new runtime](https://collectives-polkadot.subscan.io/block/0x496ed628029d9f20b3455ec4385c3bb0e9d574b2792a1008a0f0ac985d07a871)

The private pruned Asset Hub node running `stable2611` exposed these reads without the `archive_v1` methods. The reader decoded the first extrinsic’s success event in finalized block 24,225,618. In a three-block test window it visited heights 24,225,616–618 and proved an absent extrinsic had expired. At height 24,203,998 it recovered the header and parent link, while the body was pruned. A missing body leaves absence unproven. [Verified retained block](https://assethub-polkadot.subscan.io/block/0xa45f58fe1ff9fb2ef2f3ddbb3c0987e948950eeb4d86d86ba83f7c6a35f87c3c)

## Inspect persisted state

Run the inspection command against the core database or a single chain’s monitor database. Each invocation opens the existing file read-only and reads one SQLite snapshot while the service is running.

```sh
bun scripts/inspect-state.ts --database data/agent.sqlite --limit 20
bun scripts/inspect-state.ts --database "$MONITOR_DB" --prefix 0x --limit 10
```

Core observations include their source block, sequence, outcome and orphan status. The governance list shows each Pause action’s evidence, target, selected referendum, status and latest decision. The separate governance-attempt list keeps the original evidence, target, extrinsic hash, unresolved reason and finalized block visible after an action is superseded or a target is removed. A finalized dispatch failure records the attempt ID and whether the outer call or proxy failed. Later observations for the same incident and owner intent preserve that failure. A live decision with reason `no-verified-runtime-adapter` means the core recognized an eligible violation and blocked signing for that target. Monitor output identifies the active generation, applied best block, finalized boundary, sequence and pending outbox frames. Use `--key` for an exact raw value or `--prefix` for ordered cached rows. Add `--child` with a hex trie ID to inspect a child trie. The default row limit is 50 and the maximum is 1,000. An empty result means the selected key or prefix has no cached rows at the displayed checkpoint. Pending frames carry their own source block and sequence.
