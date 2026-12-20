# Operations

Run, configure, and recover `agent-fellow` and its full nodes.

[Setup](#operator-quickstart) · [Health](#check-service-and-monitor-health) · [Configuration](#configuration-surface) · [Chat](#configure-chat-providers) · [Detectors](#choose-a-detector) · [Recovery](#back-up-and-restore-a-release) · [Pause](#fellowship-pause-support) · [Inspect state](#inspect-persisted-state)

## Operator quickstart

The [default deployment](#run-the-service) starts Agent Fellow and full nodes for Polkadot Relay, Asset Hub, People, Coretime, and Collectives from one Compose file.

The nodes use named volumes and wait for their readiness checks before the monitor starts. During cold synchronization, `docker compose ps -a` shows node health, and `docker compose logs -f polkadot asset-hub-polkadot` shows progress. Rerunning `docker compose up -d` reuses those volumes. `AGENT_FELLOW_NODE_START_PERIOD` sets the bundled node health-check grace period, which defaults to two hours. The service checks config mounts and state-directory access at startup. Each monitor checks its chain identity and RPC capabilities for the declared watches on its own connection before beginning its first snapshot.

### Deployment verification

On December 11, 2026, an isolated Compose project started the bundled nodes with empty volumes. The relay became healthy first. Asset Hub downloaded 1,610.52 MiB of warp state and reached the import phase, where Docker reported an out-of-memory event and exit code 137. Compose kept the monitor stopped.

The OrbStack kernel log identifies a VM-wide OOM at 17:26:39 NZDT. The guest had a 16 GiB memory limit and no free swap at the time. Asset Hub had no container memory cap and used about 5.8 GiB of resident memory and 8.8 GiB of swap when it was killed. The other three Polkadot node processes used about 7.9 GiB of resident memory and swap combined.

An earlier import completed on the same 16 GiB guest with the same Asset Hub image and flags, before the second pair of nodes was started. That container's lifetime memory peak was 13.2 GiB when inspected after the run. The minimum memory for a repeatable empty-volume deployment is still unmeasured.

A second isolated Compose project used a fresh monitor volume and the existing healthy nodes over their private RPC network. The first monitor transaction committed sequence 1 at Asset Hub block 24,251,431, hash `0xd7cd420d9fe664825f165426e97e0cdfb75d21c53d34d2b32fbc3cf90af39852`. The recorded runtime was `statemint` spec version 2007000. The core recorded `ok` for `total-issuance`, `migration-health`, and `migration-progress` at that checkpoint. [Asset Hub runtime identity](writing-invariants.md#generate-descriptors)

The monitor stopped at sequence 34, block 24,251,464. After restart with the same volume, it retained its state generation, reported readiness at sequence 74, block 24,251,508, and advanced to sequence 99, block 24,251,533. The test projects were stopped with their volumes retained.

#### Asset Hub capacity trial on 15 December 2026

Run `bun --no-env-file scripts/measure-monitor.ts <ws-url> <baseline|reserve|delegation|both> [blocks]` against a synchronized Asset Hub node. Use a private endpoint without credentials in the command line. Each run uses disposable monitor and core databases, no delivery routes and a stopped copy for the restart. The script compares the copied checkpoint, finality, outbox count and core receipt before resuming. It also verifies the selected hash and pinned total issuance after stopping each session. To exercise recovery, disconnect only a test RPC proxy once after readiness.

The Bun monitor ran on a 128 GiB Apple Silicon host against private Docker nodes. The baseline evaluated account consumer references, issuance, migration health and migration progress on Asset Hub. Each extended workload adds the indicated checks. Peak RSS comes from macOS `/usr/bin/time -l`. Database size covers the stopped monitor file. Readiness excludes node sync. Evaluation timings cover post-ready evaluation frames including finality work. Receipt age runs from observing the head to recording its first result in the core.

| Workload | Ready / restored (s) | Rows | DB (MiB) | Peak RSS (GiB) | Evaluation p50 / p95 (ms) | Receipt age p50 / p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Asset Hub baseline | 50 / 49 | 1,962,701 | 680 | 5.1 | 4 / 18 | 6 / 20 |
| Joint reserves | 121 / 128 | 5,916,512 | 1,732 | 12.6 | 9 / 24 | 65,341 / 125,002 |
| Delegation holds | 163 / 174 | 5,946,117 | 1,741 | 12.8 | 4 / 11 | 6 / 12 |
| Both | 161 / 159 | 5,949,237 | 1,742 | 12.9 | 6 / 17 | 7 / 18 |

The 150 baseline blocks ending at 24,421,921 included 127 with two extrinsics and 23 with three to six. Both groups had 20 ms p95 receipt age. A separate baseline run restarted in 11.7 s and restored in 12.9 s. With concurrent load, a forced disconnect recovered from 24,421,576 to 24,421,619 in 84.8 s. Each stopped checkpoint matched the node's canonical hash at inspection.

A 131 s reserve evaluation delayed a batch of 66 results. The other extended runs sampled only 24 blocks each. All four restored pairs advanced with matching receipts and empty outboxes. Run the extra checks in preflight pending sustained busy-block and recovery measurements. The trial covered Asset Hub. Measure resource use on the deployment host with all five chains enabled.

**Cold nodes.** A separate empty-volume trial ran one Relay and one Asset Hub node alongside an existing pair and monitor. The 16-CPU guest had 15.7 GiB RAM and 16.7 GiB swap, initially about 8.6 and 12.2 GiB available. Relay failed at a 1.5 GiB memory cap, then reached readiness in about 12 minutes at a 4 GiB cap. Its peak was 2.69 GiB RAM and 0.65 GiB swap. Its data directory grew to 831 MiB.

Asset Hub used the synchronized local peer for warp sync and reached import after downloading 1,613.87 MiB. An 8 GiB combined limit failed. The retry reached limits of 8 GiB RAM and 16 GiB combined as guest capacity changed. Sampled peaks reached 7.05 GiB RAM and 6.17 GiB swap. Guest free swap fell to 62 MiB and Docker recorded an OOM event during import. There was no first monitor result for this deployment. Use a synchronized node or an isolated guest with more headroom. The trial does not establish a minimum memory budget.

### Guided setup and day-to-day commands

From the checkout, run `bun run operator setup` to configure chat or use existing RPC endpoints. For a standalone helper, build it with `bun run build:operator` and run it from the directory containing `compose.yaml`. Setup can save and mount a custom `config.ts`, then run a one-off preflight before starting the stack. Set `AGENT_FELLOW_CONFIG` to use a different path. Enter a credential variable name for an authenticated RPC endpoint and set it in the same environment file used for chat credentials. Pass `--external` when using a hand-written config for existing nodes. The helper remembers the mode for configurations it generates.

For chat, put the configured provider's named credential in `.env.agent-fellow`, such as `SLACK_BOT_TOKEN=…`. Compose passes that file's values to the service. Use `AGENT_FELLOW_ENV_FILE` to select another credential file. [Chat provider setup](#configure-chat-providers)

```sh
bun run operator status
bun run operator status --json
bun run operator test-chat ops
bun run operator logs
bun run operator stop
```

`status` shows container state during sync and persisted results once the monitor is running. JSON output includes both snapshots and sets `monitor` to `null` while the service is unavailable. When a running service fails to return a usable summary, the command still prints container state and exits with status 1. `test-chat` sends one explicitly requested test message from a one-off container. For a Matrix account with an active command session, stop the service before testing so the one-off process can take the device lock. `stop` keeps volumes for the next start. With just Docker, run `docker compose exec -T agent-fellow bun --no-env-file scripts/operator-container.ts status` after the service starts. Add `--json` to this in-container command for the persisted results alone.

## Running the full nodes

To start the five nodes separately, run this from the directory containing [compose.yaml](../compose.yaml).

```sh
docker compose up -d polkadot asset-hub-polkadot people-polkadot coretime-polkadot collectives-polkadot
docker compose ps
```

The four parachain nodes share the Polkadot Relay node. Wait for all relevant services to report `healthy`. The monitor connects over the project's private Docker network at `ws://<service-name>:9944`. All five node services enable `--rpc-methods=unsafe` for wildcard `state_subscribeStorage`. Keep this Docker network limited to trusted containers. Compose publishes no RPC ports to the host.

All nodes use warp sync and ParityDB. State and block pruning use the same block count for each chain, targeting about 12 hours at its usual cadence. The relay and Asset Hub use 256 MiB trie caches. Coretime, People, and Collectives use 128 MiB.

### Verify the chain adapter

From the trusted RPC network, compare pinned snapshots, feed updates, and reconnect recovery with independent RPC reads.

```sh
bun tests/chain/live.ts <private-asset-hub-ws-url> <expected-genesis-hash>
```

The monitor uses the wildcard feed for covered main-trie writes on consecutive best blocks. It uses pinned reads for recovery and for state the feed does not cover.

### Preflight a runtime upgrade

Point the selected chain in the config at a node or a Chopsticks WebSocket fixture serving the candidate block. Run the preflight with the chain genesis and the exact candidate block hash.

```sh
bun scripts/runtime-preflight.ts --config ./config.ts --genesis <genesis-hash> --block <candidate-block-hash>
```

The command reads the runtime and declared state at the requested block and uses the monitor's selector and evaluation. Checks report `runnable`, `deferred`, `unsupported`, or `execution-error`. The JSON report includes the installed code and metadata hashes and the execution runtime when the configured checks request it. The command loads the snapshot into an isolated in-memory store as pages arrive and opens no service databases. Start with a representative fixture when a declared prefix is large.

If the node reports an oversized storage response, the reader splits the requested keys into smaller batches at the same pinned block. The batches share the original deadline. A read remains incomplete if the node cannot return an individual value.

Exit code `0` means all checks ran, including any checks that reported a finding. Code `2` means the report contains unavailable checks. Code `1` means the command could not complete the pinned read or produce a report. A fixture or node must serve the parent runtime when a check requires it.

### Issuance and migration checks

`total-issuance` subtracts the sum of free and reserved balances in `System.Account` from `Balances.TotalIssuance`. It passes when the absolute difference is at most `settings.toleranceDot` on that check's configuration entry. Set the tolerance as a nonnegative decimal string in DOT with up to ten decimal places, such as `{ toleranceDot: "0.4" }`. The check compares exact plancks.

The example tolerances round the absolute differences from these December 11, 2026 finalized snapshots up to one significant figure. The scan read issuance and all account balances at the same block on each chain.

| Chain | Finalized block | Reported minus accounted (DOT) | Tolerance (DOT) |
| --- | ---: | ---: | ---: |
| Asset Hub | 24,248,880 | −514.1481327876 | 600 |
| Collectives | 10,308,462 | −1,004.700130656 | 2,000 |
| Relay | 34,255,976 | 21,663.598117034 | 30,000 |
| People | 13,404,927 | 0.3480613 | 0.4 |
| Coretime | 5,682,307 | 1.0995756975 | 2 |

Holds are already counted in reserved balances. Freezes restrict spending, and inactive issuance is included in total issuance. After a runtime upgrade, verify that `System.Account` is still the balances account store.

Use the Asset Hub issuance comparison for diagnostics while the discrepancy is being reconciled. Keep signing disabled for issuance-triggered Pause rules.

The check resumes once the FRAME controls indicate stable state. It watches the applied runtime upgrade marker and the migration cursor when the runtime exposes it. `migration-health` reports a stuck cursor as an error. `migration-progress` warns when a verified progress deadline expires. Clearing an unresolved cursor leaves its completion unknown.

## Startup, recovery, and latest-state behavior

### Cold start

The monitor clears abandoned snapshot generations in resumable batches before importing a fresh snapshot. SQLite can reuse freed pages even if the file keeps its previous size. Budget space for the active and incoming generations and the WAL.

During import the monitor follows heads and buffers writes. It pins one best block, resolves declarations and downloads the watched state. If the block is orphaned, the monitor reconciles to the replacement branch or restarts an incomplete download. Expect the first results after [snapshot activation](architecture.md#atomic-persistence). Check [service health](#check-service-and-monitor-health) to distinguish node synchronization from monitor readiness.

### Warm start

Open the database, validate its chain identity and local schema, and restore the applied best head, finalized boundary, and undo history. Rebuild invariant graphs and reconcile with the latest best head. Update the branch status of previously reported violations whose blocks were orphaned during downtime.

When the selected best hash matches the durable best hash, the monitor reuses cached storage for every scope covered by the checkpoint. It reads newly watched keys and prefixes at that hash, removes rows that leave coverage, and evaluates the current checks. Unchanged coverage requires no invariant-storage snapshot reads. Startup still verifies RPC capabilities and runtime identity. When a peer is behind durable finality or reports an ancestor of the applied best, the monitor waits for catch-up with readiness revoked. It also waits if a missing header prevents classification of a shorter branch. A verified competing branch requires pinned reconciliation. Large aggregates still require an initial O(M) calculation over their M relevant entries.

### Recovery after gaps or lag

Check the skipped intervals in [operator status](#inspect-persisted-state). A transient invariant violation between the recorded endpoints can go unseen. Transfer scans can recover intermediate events while history is retained. Balance models leave a sample gap for skipped transitions.

While evaluating a pinned head, the monitor buffers subsequent heads and writes. It drains same-branch heads in order and [reconciles forks](architecture.md#forks-and-rollback). If the buffer overflows, it discards unfinished work and reconciles the latest best hash from the durable checkpoint. Missing writes require rereading all watched keys and prefixes. If finality moves inside a net transition, the monitor rebases on pinned finalized state before pruning undo history.

Repeated gaps warrant checking RPC retention, read deadlines and processing time against the chain's block interval. [Verify the chain adapter](#verify-the-chain-adapter) · [Capacity checks](v1-implementation-plan.md#verification-and-performance-acceptance)

## Configuration surface

Start the service with `bun run start --config ./config.ts`. Relative paths
passed to `--config` start from the directory you run the command in. Relative
paths inside the file, including the data directory, invariant modules, and
command entries and working directories, start from the config file's directory.

The [example configuration](../config.example.ts) uses the five bundled genesis hashes and Compose RPC endpoints. Set the notification destination and credentials for your deployment. The example runs both System account checks and `total-issuance` on every chain. Its rules notify on Asset Hub issuance and migration findings, Collectives Scheduler errors and Relay HRMP errors, subject to [known-issue suppression](#suppress-reviewed-findings). Proposal and vote permissions are disabled. **Dry-run still sends configured notifications.**

The [configuration schema](../src/config.ts) defines these settings.

- Chain labels, expected genesis hashes, full-node RPC endpoints, and connection/retry limits. Each monitored chain restarts its child after a failed session using exponential backoff up to `retry.maxDelayMs`. A ready checkpoint resets the failure count. The core retries each chain role until shutdown. The Compose parachain nodes share one Polkadot relay RPC.
- Invariant modules, supported runtime profiles, and semantic settings.
- Database directory.
- Freshness requirements for automated actions.
- Migration-specific progress expectations where supported.
- Explicit proposal/vote permissions, the public `governance.proxyFor` account, and `governance.signer.secretEnv` for live signing.
- Named chat providers, their credentials, and notification routes with destinations and retry settings.
- [Executable checks](#run-an-executable-check) and their schedules.
- [Governance dry-run mode](#export-unsigned-governance-transactions).

### Run an executable check

Add an entry under `chains[].checks` with `id`, `intervalMs` and `command`. Set `command.runtime` to `bun` or `exec` and `command.entry` to the script or executable path. Optional `args`, `cwd` and `env` specify arguments, working directory and environment variable names. Change `revision` (default `"1"`) when the check changes. The scheduler skips ticks while a run is in progress.

The [scheduler](../src/core/scheduled-checks.ts) writes one JSON object to stdin with `genesis`, `label`, `checkId` and `block` containing `hash` and `number`. Pin any chain reads to that hash. Exit successfully and write one [result](../src/types.ts) to stdout, such as `{"status":"ok"}` or `{"status":"warning","message":"Report overdue"}`. Findings (`warning` or `error`) require a message and can include a fingerprint. Any result can include JSON `details`. A timeout, nonzero exit or invalid output produces an execution failure.

The core verifies the branch before allowing an alert and rechecks provisional results after restart. Fork corrections use the original destination. Executable results cannot authorize Pause. [Integration fixture](../tests/integration/scripts.test.ts) · [Command limits](#limits-and-defaults)

### Choose a detector

Both detectors can record findings in shadow mode. Omit `notificationId` until the owner selects a review route. Neither detector authorizes Pause. Use a [paired backup](#back-up-and-restore-a-release) for both. [Core-only repair restrictions](#rebuild-a-monitor-from-a-surviving-core-database)

### Monitor large DOT transfers

Add `monitor.largeTransfers` to a Polkadot Asset Hub monitor that already runs invariants or balance outliers. Set `minimumDot` to a positive decimal string with up to ten fractional digits. Each native `Balances.Transfer` event at or above that amount matches independently. The [pilot sample](implementation/outstanding-event-notifications.md) shows how match volume varied with the threshold. Remove `notificationId` to pause initial sends while scanning and follow-ups for prior notices continue.

Live notices are provisional until the source block finalizes. A delivered notice is corrected if its block leaves the selected branch, and reinstated if that block returns after a correction was delivered. Catch-up scans record historical matches without sending initial notices. A threshold edit applies when a block is first successfully scanned, including pending recovery work. A block already scanned keeps its recorded outcome.

`bun run operator status` shows transfer scan progress, the oldest gap, and recent match and delivery counts. The scan position is independent of the finalized head. A failed finalized scan gets one recovery attempt after 30 seconds. The monitor records unresolved heights separately, so later empty scans can be compacted while reported contiguous coverage stops at the oldest gap. [Inspect the receipt](#inspect-persisted-state) for the source hash, event index, raw amount, threshold and linked delivery attempts.

### Monitor native balance outliers

Choose one policy per chain. For an owner-defined minimum decrease, use `monitor: { balanceOutliers: { minimumDecrease: "20" } }`. This synthetic example uses native base units. Set a positive integer string within the balance range. There is no default. Omit `notificationId` for shadow mode. Use a named notification route only after agreeing on the threshold, provisional delivery and destination.

The first snapshot establishes opening balances. On each covered consecutive block the fixed rule compares the decrease in each account's `free + reserved` to the inclusive minimum. In the [paired fixture](../tests/integration/event-notifications.test.ts), losing 19 units passes, losing 21 triggers, and deleting an account with 20 triggers at equality. Account creation and a transfer from free to reserved produce no decrease. A gap or incompatible account layout leaves the transition unavailable. Check coverage with `bun run operator status`.

The notice reports net movement from all causes. Authorization and intermediate transfers cannot be inferred from these endpoints. The detector needs no training, event reads or signing. A delivered provisional finding gets a correction if the source leaves the selected branch and a reinstatement if it returns.

For **percentile scoring**, omit `minimumDecrease`. Collect consecutive finalized state samples and a separate holdout across quiet and busy periods. Check sample balances independently. Measure gaps, lag, tail availability, notice volume and resource costs against a run with the detector disabled before choosing per-chain settings.

Set `monitor.balanceOutliers` on any configured chain, alone or alongside invariants. It measures each account's net change in `free + reserved` from all causes, including fees and rewards. Offsetting movements within a block cancel out. A shift between free and reserved also leaves the total unchanged.

| Setting | Meaning |
| --- | --- |
| `sizePercentile` | Score the absolute size of each nonzero change in native base units. |
| `burstPercentile` | At the end of a complete window, compare the number of changes and the sum of decreases to separate cutoffs. Either can trigger a finding. An account can contribute once per block. |
| `windowBlocks`, `trainingWindows` | Blocks per aligned window and number of consecutive finalized windows used for training. |
| `minimumTail` | Minimum sample ranks above the selected rank. For bursts, the training window count must allow this many ranks. |
| `maxTrainingLagBlocks` | Maximum distance from the training end to the block before the scoring window. |

Supply at least one percentile as a decimal string strictly between 0 and 100 with up to six fractional digits. A value equal to the cutoff does not trigger a finding. Use positive integers for window sizes and `minimumTail`. Lag can be zero.

This example enables both scores in shadow mode. Its values illustrate the configuration. Select production settings using the chain's own measurements.

```ts
balanceOutliers: {
  windowBlocks: 10,
  trainingWindows: 100,
  minimumTail: 5,
  maxTrainingLagBlocks: 20,
  sizePercentile: "99",
  burstPercentile: "95",
},
```

Check `bun run operator status` for coverage, training bounds, cutoffs and recent findings. The [model](architecture.md#transfer-events-and-balance-outliers) keeps its decision for the entire scoring window.

| Baseline status | What to check |
| --- | --- |
| `warming-up` | Wait for enough finalized windows since sampling began. |
| `coverage-gap` | Inspect skipped heads and layout changes. The training span must become contiguous again. |
| `stale` | Compare applied finality and aligned training end with the lag limit. |
| `insufficient-tail` | Check the sample count against the percentile and `minimumTail`. Size scoring can be unavailable while bursts still run. |

When upgrading from the statistical transfer pilot, replace `monitor.transferOutliers` with `monitor.balanceOutliers` and begin in shadow mode. The migration starts a new baseline, retires queued statistical transfer notices, and retains historical core receipts and delivery records. The historical [collector](../scripts/collect-transfer-history.ts) and [replay](../scripts/replay-transfer-outliers.ts) measure transfer events. Balance models need consecutive account-state samples.

### Export unsigned governance transactions

Start the service with `bun run start --config ./config.ts --dry-run` and capture stdout. The flag enables dry-run even when the file sets `dryRun: false`. Without the flag, the service uses the configuration, which defaults to dry-run. Enable the proposal and vote permissions that the rule needs and set `governance.proxyFor` to the public Fellowship member account. The service can omit `governance.signer` entirely.

When a fresh accounting violation and a verified target adapter produce an eligible transaction, stdout receives a JSON line with `kind: "unsigned-governance-transaction"`. It includes the target chain genesis, the target block hash used to prepare the call, the proxied account, the operation, the SCALE `callData`, and the `unsignedExtrinsic`. The operator can review the call against current chain state and import `callData` into a signing tool for that chain. Sign with the authorized delegate, using the current nonce and runtime. The bare `unsignedExtrinsic` is for inspection or import. Governance calls require a signature before submission.

The core suppresses repeated exports of the same transaction while the action remains eligible. If the operator submits it independently, the core can discover the finalized state and emit the next eligible step, such as a vote. The core defers export while an earlier live attempt for the same action is unresolved. Dry-run creates no signing attempt and broadcasts no transactions. Notifications and read-only reconciliation of earlier live attempts still run.

The shipped service reports `no-verified-runtime-adapter` for a matching Pause action until the live Pause adapter is registered. Fixture adapters exercise unsigned export without enabling a live target.

### Configure alert repetition

Set `repeat` on a rule's `notify` action. The rule's `status` selects the severity. Omit `repeat` or set `{ kind: "once" }` to send one alert per incident, route, and severity. Set `{ kind: "interval", intervalMs: 3_600_000 }` to allow one-hour reminders at that level. The example keeps migration warnings once-only and repeats stuck-migration errors hourly. [Example configuration](../config.example.ts)

The first alert at each severity can send immediately. After delivery succeeds or ends in a definitive failure, the core waits for the interval and a fresh matching result on the current branch before it queues a reminder. Pending sends, retries, and reconciliation block new alerts at that severity. If the first delivery fails or its lookup stays inconclusive, a once-only route can try a fresh matching observation after `retry.maxDelayMs`. Interval routes follow their configured interval. Both policies respect a longer provider `retryAfterMs` for that incident, route and severity even after retries run out. An inconclusive lookup can lead to duplicate alerts. The core retains the uncertain receipt and sends fork corrections for possibly delivered notices. Delivery history survives restart and is scoped to the route's provider and destination. Fork corrections follow the original delivery. Rules that target the same check, route, and severity on one chain must agree on the repeat policy.

The first line identifies a reminder or fork correction. Retries keep the delivery ID.

### Configure chat providers

Declare each account or executable in `chatProviders`. Set `providerId` and `destination` on each `notifications` entry. Rules can target multiple routes through separate `notify` actions. Multiple routes may share one provider.

| Provider `kind` | Provider settings | Route destination |
| --- | --- | --- |
| `slack` | `botTokenEnv` names the bot token. Invite the bot to the channel and grant `chat:write`. | `slack:C0123456789` |
| `telegram` | `botTokenEnv` names the bot token. Grant the bot access to the chat. | `telegram:-1001234567890` or `telegram:-1001234567890:42` for a forum topic |
| `matrix` | `accessTokenEnv`, `baseUrl`, and optional `stateDirectory`. | `matrix:!ops:example.org` |
| `script` | `command` and optional `credentialEnv`. See [custom notification scripts](#custom-notification-scripts). | A destination understood by the script |

Keep a provider ID bound to the same account or executable. A route change affects new deliveries. The core retains the recorded provider ID and destination for previous deliveries and their corrections.

Alerts include the original block, result, incident, and delivery IDs. Corrections also include the replacement block and original delivery ID. Check text is shortened to 1,200 UTF-16 code units and rendered with literal mentions. The core stores the provider message ID and honors an explicit rate-limit delay. An uncertain built-in send stays available for operator review with its original request. [Slack adapter](https://chat-sdk.dev/adapters/official/slack) · [Telegram adapter](https://chat-sdk.dev/adapters/official/telegram)

### Forward service logs to chat

To opt in, add `logForwarding` entries that reference existing notification routes. A dedicated destination can receive the logs using the same provider account.

```ts
logForwarding: [
  {
    notificationId: "ops-logs",
    minLevel: "warn",
    sources: ["core", "monitor"],
    batchIntervalMs: 30_000,
    maxMessagesPerMinute: 2,
    maxBufferedRecords: 100,
  },
]
```

Set `chainGenesis` to restrict an entry to a configured chain. Forwarded records include the timestamp, severity, source, chain when known, and sanitized message. Local logs retain their structured fields. Each entry accepts up to 60 messages per minute and buffers up to 1,000 records. A full buffer drops new records, and an unsuccessful batch expires after its send attempt. The service logs dropped records and failed sends locally. Invariant alerts and fork corrections run independently of log sends and get priority when queued.

### Custom notification scripts

The core appends these arguments after any configured `command.args`. The message is one argument, including its line breaks.

```text
send <destination> <delivery-id> <message>
reconcile <destination> <delivery-id>
```

Use the delivery ID to look up an uncertain send. Return one JSON result on stdout. A successful delivery can return `{"status":"delivered"}` and optionally include `"receipt":{"messageId":"provider-id"}`. Return `{"status":"retryable"}` when the provider definitively did not accept the message and another send is safe. An optional `retryAfterMs` sets a minimum wait. Use `{"status":"permanent"}` for a definitive rejection and `{"status":"unknown"}` when acceptance remains uncertain.

### Send alerts to encrypted Matrix rooms

Use an HTTPS homeserver URL and a private state directory. The state directory defaults to `matrix` under the service data directory. The notifier accepts HTTP on loopback for local fixtures. Give the bot a device-bound access token and join it to the encrypted room before starting the service.

Every route using that device must point to the same state directory and homeserver URL. The notifier looks up the token's account and device, takes the exclusive device lock, restores sync and encryption state, then waits for a server sync. A second invocation finding the device busy returns a retryable rejection. An unencrypted or unjoined room returns a permanent rejection. Preserve the latest device state during a move. When restoring an older backup after the device has sent more messages, provision a fresh device and token before resuming delivery.

Reconciliation returns `unknown` for sends without a receipt. [Beeper Matrix adapter](https://github.com/beeper/chat-adapter-matrix)

### Suppress reviewed findings

Add a `fingerprint` to a `knownIssues` entry to suppress a reviewed finding at startup. Use the chain genesis, check ID, revision, severity, and fingerprint from the reviewed result. Inspect the stored result with [inspect-state](#inspect-persisted-state). Only checks that emit a fingerprint support configured suppression. Review the underlying evidence before copying a fingerprint. The [example configuration](../config.example.ts) includes the reviewed Relay HRMP counter differences and Collectives Scheduler lookups.

A matching result opens or updates its incident and bypasses alert delivery. Changed evidence, including a partial repair that leaves a different set of failures, goes through the configured notification rules. A pass stops the local status lines. Removing the configuration entry restores normal alerting for future results. A queued send or safe retry is dropped if its evidence matches a configured suppression when the core claims it. The core still reconciles uncertain deliveries and corrects alerts already delivered on an orphaned branch. Governance rules continue to apply.

The core prints an informational `Known issue persists` line on the first fresh match and at most once per hour per issue while fresh matches continue. The line identifies the block and recorded result and stays in the local service log. The hourly limit starts over on a core restart.

`bun run operator status` displays the issue ID beside the latest surviving result when its evidence matches a configured suppression. JSON output exposes the ID in `suppressedBy` for each check.

### Observe and control the agent in chat

Enable the built-in provider's `commands` and configure the allowed channels and owners using provider-native IDs. Matrix uses full room and user IDs. Telegram uses numeric chat and user IDs as strings. For a Telegram forum topic, use `<chat-id>:<topic-id>` in `channelIds`. Add issues without a `fingerprint` to `knownIssues` to allow acknowledgment. [Configuration schema](../src/config.ts)

| Provider | Command prefix | Acknowledge a matching alert | Reply |
| --- | --- | --- | --- |
| Slack | `/fellow` | **Acknowledge known issue** button | Ephemeral |
| Telegram | `/fellow` | **Acknowledge known issue** button | In the chat or topic |
| Matrix | `!fellow` | ✅ reaction on the alert | Encrypted in the room |

Start with `/fellow help` on Slack or Telegram, or `!fellow help` on Matrix. You can also mention the bot at the start of a message and follow the mention with a command. Only configured owners in allowed conversations can use commands. Choose rooms and topics where everyone may see the results for all configured chains.

| Command after the prefix | What it does |
| --- | --- |
| `status` | Shows governance mode, open incident count, known issue IDs and numbered chains with monitor state and ready block heights. |
| `checks 1` | Lists the latest recorded outcome, block and UTC observation time for checks on chain 1. Chain numbers follow the current configuration order. |
| `check 1 total-issuance` | Shows up to five recent results with revisions, the latest block hash and result ID, and a matching issue ID if available. Monitor results include a short filtered message or reason when available. |
| `incidents` | Lists open incidents with the last evaluated finding for each. A later deferred or unsupported result can leave an incident open. |
| `issues` and `status <issue-id>` | List known issues and their acknowledgment or suppression settings, then inspect the latest result for one issue. |
| `watch 5` and `unwatch` | Send status now and once a minute for five minutes, or stop your watch here. The default is 10 minutes and the range is 1–60. A new watch replaces yours in this conversation. Watches end on service restart. |
| `update` | Install the current published image on a [managed Compose deployment](#update-from-chat). The result goes to the original conversation. |
| `run 1 <check-id>` | Bring forward an idle executable marked `scheduled` in `checks 1`. Use `check 1 <check-id>` to see its result. The schedule resumes from the new start time. An active or disconnected check cannot be queued. Monitor invariants run automatically on best heads. |
| `ack <issue-id>` and `unack <issue-id>` | Silence matching notifications until a surviving pass, or clear the acknowledgment for future findings. This applies across routes. Configured fingerprint suppression stays in effect. |
| `ack-alert <delivery-id>` | Acknowledge a matching known issue using an alert delivered to this provider and destination. |

Lists show six entries per page. Follow the next-page command in the reply, such as `/fellow checks 1 2`. Recorded results exclude orphaned observations. During a branch recheck, the latest affected result is unavailable and its older alerts cannot be acknowledged by delivery ID or action. Use `status` to check current readiness before relying on an old result.

Enabling commands lets owners request any scheduled check configured in this service. The scheduler uses the existing chain session, executable, arguments and environment. Chat cannot supply shell commands, change governance mode or request signing. The core records control events before acting so provider retries cannot repeat a run or restart a canceled watch. A restart can interrupt a requested run. Acknowledgments and their removal persist across restarts.

For example, add these fields to a Slack provider and replace the example IDs with the workspace, channel and owner IDs.

```ts
commands: {
  signingSecretEnv: "SLACK_SIGNING_SECRET",
  teamId: "T0123456789",
  channelIds: ["C0123456789"],
  ownerUserIds: ["U0123456789"],
},
```

For Slack and Telegram, set `chatWebhook: { port: 8080 }` and route public HTTPS requests for `/chat/<providerId>` to the listener. It defaults to `127.0.0.1`. With Compose and a host reverse proxy, bind it to `0.0.0.0` inside the container and publish the port on host loopback.

- **Slack.** Set `signingSecretEnv` and `teamId` in `commands`. Point the app's slash-command, event, and interactivity request URLs to the endpoint. Register `/fellow`, subscribe to `app_mention`, grant `commands`, `app_mentions:read`, and `chat:write`, and invite the bot to the channels. [Slack adapter setup](https://chat-sdk.dev/adapters/official/slack)
- **Telegram.** Set `signingSecretEnv` in `commands` and register the same value as the webhook's `secret_token`. Allow `message` and `callback_query` updates and register `fellow` in the bot's command menu. [Telegram adapter setup](https://chat-sdk.dev/adapters/official/telegram)
- **Matrix.** Join the bot to the allowed encrypted rooms. A single subprocess receives commands and sends alerts with the same Matrix device. Configure one provider per device and preserve its state directory across restarts. [Beeper Matrix adapter](https://github.com/beeper/chat-adapter-matrix)

Owners can acknowledge a configured issue before it first occurs or while it is open. Acknowledgments suppress new alerts and reminders. The core retains observations, previously queued deliveries, and corrections. A surviving evaluated pass ends the acknowledgment, allowing a later recurrence to alert. A fork that orphans the pass restores the acknowledgment. Deferred, unsupported, and execution-error outcomes preserve it. Governance rules continue to apply.

### Limits and defaults

Durations are integer milliseconds from 1 to 2,147,483,647. Counts are safe integers. Positive counts start at 1. Retry counts also accept zero.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `chain.connectionTimeoutMs` | 10,000 | Deadline for connection setup and individual RPC reads. |
| `chain.retry` and `notification.retry` | Unlimited chain retries, 5 notification retries, 500 ms initial, 30,000 ms maximum | Delay doubles after each retry. The maximum must be at least the initial delay. A definitive retryable notification rejection can supply a longer minimum wait. |
| `freshnessMs` and `heartbeatTimeoutMs` | 30,000 and 15,000 | Maximum age of action evidence and maximum time between monitor heartbeats. |
| `migrationProgressMs` on the `migration-progress` check entry | Unset | Optional deadline for lack of observed migration progress. |
| `command.timeoutMs` and `maxOutputBytes` | 30,000 ms and 65,536 bytes | Wall-clock and output limits for each executable invocation. |

## Fork simulation

Chopsticks 1.6.5 immediately finalizes every head it emits through `chainHead_v1_follow`. For pre-finality fork tests, use Chopsticks to build blocks and serve pinned storage, and control best-head and finality events independently at the test source boundary. Keep one common finalized block, select a branch that raises an alert, then select a sibling branch and assert the correction and replacement result before advancing finality.

## Deployment and upgrades

- Keep the data directory on persistent storage. Include [snapshot staging](#cold-start) and [core history growth](implementation/core-database-growth.md) in the disk budget.
- The core and each monitor [apply their own migrations](../src/db/connection.ts) on startup. Test upgrades on a [backup copy](#back-up-and-restore-a-release).
- Use Chopsticks dry runs to exercise startup, recovery, invariant evaluation, and action eligibility. Use a verified test adapter to also exercise unsigned transaction export. Verify the chain identity, declared storage coverage, and freshness of supported results on the intended networks.
- Review the [Pause prerequisites](#fellowship-pause-support) and [capacity criteria](v1-implementation-plan.md#verification-and-performance-acceptance).

### Run the service

**Compose.** Copy [compose.yaml](../compose.yaml) to the host and run these commands from its directory. The published image includes the five-chain configuration. Compose starts the full nodes and waits for all five to report healthy before starting Agent Fellow. Initial synchronization needs substantial RAM and disk. [Deployment observations](#deployment-verification)

```sh
docker compose up -d
docker compose ps -a
docker compose exec -T agent-fellow bun --no-env-file scripts/operator-container.ts status --wait
```

Compose checks GHCR for `latest` whenever you run `up`. After [backing up state](#back-up-and-restore-a-release), set `AGENT_FELLOW_IMAGE` to a digest reference to deploy that exact monitor image.

**Existing full nodes.** To run only the monitor, put all five synchronized WebSocket URLs in `.env.agent-fellow` with permissions set to `600`. The endpoints must be reachable from the container. [RPC requirements](#verify-the-chain-adapter)

```dotenv
RELAY_RPC=wss://relay.example.invalid
ASSET_HUB_RPC=wss://assethub.example.invalid
PEOPLE_RPC=wss://people.example.invalid
CORETIME_RPC=wss://coretime.example.invalid
COLLECTIVES_RPC=wss://collectives.example.invalid
```

```sh
docker compose run --rm --no-deps agent-fellow check &&
  docker compose up -d --no-deps agent-fellow
```

**systemd.** Install the release, both migration sets, and its production dependencies under `/opt/agent-fellow` with root ownership. Install Bun 1.4.4 at `/usr/local/bin/bun`, point the configuration at RPC endpoints reachable from the host, and install `deploy/agent-fellow.service` in `/etc/systemd/system/`. Systemd creates the private persistent state directory for the service account. The optional root-readable `/etc/agent-fellow/environment` supplies named credentials to the core.

```sh
systemctl daemon-reload
systemctl enable --now agent-fellow.service
journalctl -u agent-fellow.service -f
systemctl stop agent-fellow.service
```

Validate the installed unit with `systemd-analyze verify /etc/systemd/system/agent-fellow.service`. After a restart, check that the monitor advances from its saved checkpoint.

### Update from chat

The Compose updater is opt-in. Use a Linux host with a local Docker daemon, Compose, Buildx, Bun 1.4.4, and a GitHub CLI login that can verify attestations for `xlc/agent-fellow`. Use an attested published image and a deployment with `dryRun: true`. Keep the updater checkout, Compose files and GitHub CLI credentials writable only by trusted host operators. The updater socket is mounted only into Agent Fellow. Treat code executed in that container, including configured scripts, as trusted for this installation.

In the chat provider configuration, set `commands.allowUpdate: true` alongside the existing owner and conversation allowlists. Put Compose customizations such as webhook ports in `compose.override.yaml`. The updater records the running project's name, Agent Fellow data volume, image digest, and config bind mount if present.

From the running Compose deployment directory, install the updater's dependencies and initialize it. The supplied systemd unit runs as root and uses `/opt/agent-fellow` for the project and `/usr/local/bin/bun` for Bun. Run initialization and managed operator commands as the updater account so they can read the same deployment files and GitHub CLI credentials.

```sh
bun install --production --frozen-lockfile
bun --no-env-file scripts/update-host.ts init
sudo install -m 0644 deploy/agent-fellow-updater.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agent-fellow-updater.service
bun run operator start
```

Use `bun run operator start --external` for an installation that uses existing RPC endpoints. Managed operator commands include `.agent-fellow-update/compose.json`, which pins the image and reuses the existing Agent Fellow volume. Retain that file and the host updater's job database between starts.

Send `/fellow update` on Slack or Telegram or `!fellow update` on Matrix. The command acknowledges the job and posts the running version and chain status when the replacement starts. Slack posts the result as a channel message. Matrix uses the configured device, and Telegram preserves the originating topic. Chain sessions can still be synchronizing at startup. Check `/fellow status` or `!fellow status` for the current state.

The updater verifies and pulls the digest before replacing just `agent-fellow`. It reuses the running data volume directly. Empty SQLite caches initialize on startup. If startup fails, inspect the job and the container logs. To select a working release, edit the `agent-fellow` image in `.agent-fellow-update/compose.json` to its verified digest, then use the managed start command. If you need to rebuild the SQLite caches, stop the service and clear the core and monitor databases together. Keep the Matrix device directory and owner settings. [Design and failure handling](implementation/chat-self-update.md)

```sh
bun --no-env-file scripts/update-host.ts status
journalctl -u agent-fellow-updater.service -n 100
bun run operator logs
```

### Check service and monitor health

A healthy node has peers and is synchronized. A running service or monitor process can still be downloading, catching up, or restoring state. Look for `Starting chain session` followed by `Chain session ready` for the same genesis and role. The first ready record for each monitor session includes its applied block hash, number and transition sequence. `Restarting session` reports the failure reason, retry count and backoff. Retries at the maximum delay log at error level so log forwarding can report an ongoing outage.

Common reasons include `deadline` for a timeout, `session-lost` for an interrupted RPC session, and `session-closed` when the monitor pipe closes. When the worker reports its own failure, the preceding `Monitor session failed` entry with the same genesis gives the worker's reason.

Use the operator status command to compare the monitor checkpoint with results received by the core. Its database reads show committed progress, and the Compose table or service logs show process state. Heartbeats establish process liveness. A ready checkpoint establishes synchronization at that sequence. Automation additionally requires an evaluated accounting violation that passes the current rule, freshness and branch checks. Deferred, unsupported and execution-error outcomes remain recorded. During catch-up, already committed alerts can still be delivered. [Operator commands](#guided-setup-and-day-to-day-commands) · [Inspect persisted state](#inspect-persisted-state)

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

[Automated restore drill](../tests/integration/chain.test.ts)

### Rebuild a monitor from a surviving core database

**Use [paired restore](#back-up-and-restore-a-release) if the affected chain has `largeTransfers` or `balanceOutliers` configured, or the core retains event receipts for it.** The [repair command](../src/operator/repair-monitor.ts) rejects these cases even in shadow mode. Removing a detector from configuration leaves existing receipts in place.

When one chain's monitor database is missing or older than its core receipts, the service reports the mismatch and holds new sends backed by that chain's unchecked monitor results. The repair uses the finalized boundary recorded by a previously ready monitor. It requires node finality to cover the stored results under review and enough retained headers to classify them. Use a paired backup when core history has also been lost or the repair cannot establish the branch.

Stop the service and copy the data directory as in the backup procedure. Point a copy of the configuration at that stopped data copy and use a reachable RPC for the affected genesis. Run:

```sh
bun --no-env-file scripts/repair-monitor.ts --config ./repair-config.ts --genesis "$GENESIS"
```

The command stages a monitor snapshot at a verified finalized block and commits corrections into the copied core database. It queues corrections for delivery by the service. If interrupted, rerun against the same copy and keep the staged `.repair` database until the command succeeds. A replaced monitor database is saved beside the installed one with a `.before-repair` suffix. Archive any backup from a previous completed repair before starting another repair. After installation, start one service instance on the repaired copy and verify fresh readiness and correction delivery. [Repair fixture](../tests/integration/repair-monitor.test.ts)

## Fellowship Pause support

**Live Pause is blocked.** The shipped service has no verified Pause adapter. Keep the primary Fellowship key outside the service. Keep issuance-triggered signing disabled until the [Asset Hub issuance discrepancy](#issuance-and-migration-checks) is reconciled.

Before enabling an adapter, verify the following at pinned finalized blocks on the intended chains.

- On Collectives, confirm the deployed Pause tracks, minimum voting rank, voter eligibility, proposal representation, fees and deposits. Verify that the authorized delegate has the required restricted proxy and call permissions.
- On Asset Hub, confirm the destination call and accepted enactment origin. Check the complete path from the authorized proposal through enactment and verify finalized receipts, including the inner proxy outcome.

Use [upstream track work](https://github.com/polkadot-fellows/runtimes/pull/1411) and the [runtime changelog](https://github.com/polkadot-fellows/runtimes/blob/main/CHANGELOG.md) to identify candidate changes. Deployment requires independent verification.

The offline retention fixture compares inline submissions and decision deposits on tracks 11 and 13, and a proxied vote on track 11, with finalized Collectives call bytes. It uses a stub signer and simulated broadcast. [Fixture](../tests/governance/retention-target.test.ts) · [Track 11 submission](https://collectives-polkadot.subscan.io/extrinsic/10290584-2) · [Track 13 proxy submission](https://collectives-polkadot.subscan.io/extrinsic/10255374-2) · [Track 11 proxy vote](https://collectives-polkadot.subscan.io/extrinsic/10303329-2)

The Fellowship poll reader verifies storage layouts and applies the known minimum rank for the selected track. Tracks outside that policy return an unsupported outcome.

Run `bun scripts/inspect-fellowship-referenda.ts <collectives-ws> [finalized-height] --proxy <owner> <delegate>` to read the grants for that pair. The inspector checks the pinned `Proxy.Proxies` layout and reports every matching grant. It reports an exclusive immediate type only when the delegate has exactly one grant from that owner and its delay is zero. The runtime filter determines what calls that type permits.

### Inspect ongoing Fellowship referenda

Run `bun scripts/inspect-fellowship-referenda.ts <collectives-ws> [finalized-height]`. Omitting the height selects the node’s finalized tip. The command verifies the Collectives genesis and the layouts of `FellowshipReferenda.ReferendumCount` and `ReferendumInfoFor`. It reads every allocated index at the same hash, in pages of 128, and prints the ongoing polls after completing the scan. Each row includes the encoded origin, track, enactment timing and either inline call bytes or a lookup hash and length. For each lookup, the inspector reads `Preimage.PreimageFor` at the same block and reports whether the verified bytes are available. The command has a 30-second deadline. [Inspector](../scripts/inspect-fellowship-referenda.ts)

### Inspect a finalized governance extrinsic

Run `bun scripts/inspect-finalized-extrinsic.ts <retained-history-ws> <expected-genesis> <height> <extrinsic-hash>`. The node must retain the selected block body, its events and the parent’s runtime metadata. The inspector uses `chain_getBlock` and `chain_getHeader`, checks finality and the canonical header hash, locates the exact extrinsic in the block body and decodes its events using the parent block’s runtime metadata. Output contains only events in that extrinsic’s execution phase. The command has a 30-second deadline. [Inspector](../scripts/inspect-finalized-extrinsic.ts)

### Reconcile pending submissions

On restart the core checks its database for signed attempts awaiting settlement. Keep the original target genesis and RPC endpoint in the configuration so the core can read finalized history after removing a signer, a rule or its adapter. This also works in dry-run mode. A missing endpoint leaves the attempt pending until the chain is configured again. The history connection closes when the outstanding attempts settle.

Verify that the RPC node retains block bodies and execution metadata throughout the transaction mortality window, including across runtime upgrades. If a required body is pruned, the core cannot prove the transaction was absent. Restore access to the missing history before retrying an unresolved submission.

## Inspect persisted state

Run the inspection command against the core database or a single chain’s monitor database. Each invocation opens the existing file read-only and reads one SQLite snapshot while the service is running.

```sh
bun scripts/inspect-state.ts --database data/agent.sqlite --limit 20
bun scripts/inspect-state.ts --database "$MONITOR_DB" --prefix 0x --limit 10
```

For a service summary, run `bun scripts/inspect-state.ts --config ./config.ts`. Add `--genesis <hash>` to select a chain or `--json` for structured output. The summary reads a snapshot of each database and compares the per-check result sequence with the captured checkpoint. It shows stale results, monitor results awaiting core ingestion, synchronization gaps, and pending or uncertain deliveries.

For a check, copy the chain genesis hash and result ID from `bun run operator status` or the alert. Status JSON includes `result.id` for each displayed result. For a transfer or balance finding, use the receipt ID from the core observations as `RESULT_ID`.

```sh
bun scripts/inspect-state.ts --database data/agent.sqlite --genesis "$GENESIS" --result "$RESULT_ID"
```

The lookup returns the outcome and evidence from the result's block, along with its current orphan status. The `account-consumer-references` check reports the total number of accounts with consumers but no providers and up to five account IDs with their reference counts. When `truncated` is true, the sample covers only part of the finding.

Core observations include their source block, sequence, outcome and orphan status. The governance list shows each Pause action’s evidence, target, selected referendum, status and latest decision. The separate governance-attempt list keeps the original evidence, target, extrinsic hash, unresolved reason and finalized block visible after an action is superseded or a target is removed. A finalized dispatch failure records the attempt ID and whether the outer call or proxy failed. Later observations for the same incident and owner intent preserve that failure. A live decision with reason `no-verified-runtime-adapter` means the core recognized an eligible violation and blocked signing for that target. Monitor output identifies the active generation, applied best block, finalized boundary, sequence and pending outbox frames. Use `--key` for an exact raw value or `--prefix` for ordered cached rows. Add `--child` with a hex trie ID to inspect a child trie. The default row limit is 50 and the maximum is 1,000. An empty result means the selected key or prefix has no cached rows at the displayed checkpoint. Pending frames carry their own source block and sequence.
