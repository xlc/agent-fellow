# Writing invariants

The examples use the V1 invariant SDK. Checks share the raw watch cache and compatible decoded views within each chain monitor. See [atomic transition processing](architecture.md#atomic-transition-processing) for when checks run and when results become durable.

Use the [runtime pallet inventory](invariant-coverage-inventory.md) to choose the next relation to verify. The [check catalog](#polkadot-checks) records existing predicates and pinned evidence.

## Define an invariant group

Put network-specific checks in `checks/<network>/` and reusable checks and helpers in `checks/shared/`. Each network's `index.ts` default-exports the checks available for that network. The [root index](../checks/index.ts) lists those groups by genesis hash. Pass `"warning"` or `"error"` as the first argument when defining a check. The monitor converts each export name to a check ID, such as `accountConsumerReferences` to `account-consumer-references`.

Export checks by name. `checksFor` collects the checks from each supplied module or group and applies the chain allowlists. For a module that also exports helpers, pass the check exports in an object, as `checksFor` does for `totalIssuance`. Register a new shared module in [`checks-for.ts`](../checks/shared/checks-for.ts), or import a new network-specific module in its network index.

A typed check registers its storage reads and returns a function that evaluates one assertion. The SDK settles the declared inputs first. A failed assertion reports its expected and actual values alongside the check ID. [System checks](../checks/shared/system.ts)

The evaluation function can accept a `settings` getter for the JSON settings on its configured check entry.

- `Session.Validators()` registers a plain read, and `System.Account(address)` registers a read of one map key. An absent defaulted entry uses its FRAME metadata default. An absent optional entry returns `undefined`.
- `System.Account.count(predicate)` counts matching rows. `System.Account.sum(project)` adds a `bigint` contribution per row. Both update incrementally after the initial scan. Their callbacks can use the row and constants. Use the reactive map operators for projections that depend on other storage reads.
- Compute expensive diagnostic details lazily with a function and encode large amounts as strings in JSON. [Issuance check](../checks/shared/total-issuance.ts)
- The monitor verifies compatibility before reading cached state. An unknown layout produces `unsupported`. Malformed bytes produce `execution-error`. Runtime profiles can defer a check during migration. Use `defineInvariant` for custom branch selection or operators such as reactive maps and child-trie storage.

### Assign checks to chains

Register a network's index in its `monitor.invariants`. Each entry names the module and lists the check IDs to run. Place any settings or accounting category on the corresponding check entry. This entry runs both System checks on Polkadot Relay.

```ts
invariants: [
  {
    module: "./checks/relay/index.ts",
    checks: [
      { id: "account-existence-references" },
      { id: "account-consumer-references" },
    ],
  },
],
```

Each chain runs the module against its own pinned state and records its own outcomes. A shared check can use one PAPI storage binding when its entries match across chains. If a supported chain has a different layout, give it a binding from its own descriptor and use the same evaluation function. Review runtime semantics for each target chain. Rules and known issues refer to the chain genesis and check ID. Each check ID must be unique within its chain. Renaming an export changes the recorded identity and requires updating configuration references. Configurations can also register an invariant group for multiple chains using `sharedInvariants`. Set `monitor: {}` on a chain that receives all its checks through `sharedInvariants`.

A failing check can attach a `fingerprint` in its assertion context to support [configured suppression](operations.md#suppress-reviewed-findings). Pass fixed-order rows to `findingFingerprint` with identities and discrepancy values for every failure represented by the fingerprint. The helper normalizes row order. Omit the fingerprint if a failure lacks that evidence. Keep volatile block context and diagnostic wording out of the fingerprint, and update the check revision if the fingerprint's meaning changes.

`frameCheck` uses the Asset Hub descriptor as a reference for storage layouts and applies the FRAME migration guard. The chain configuration selects where to run each check. For checks with chain-specific assumptions, pass `chains` in the check's third argument to enforce a genesis allowlist. The System account checks rely on runtime layout validation. The issuance check specifies a chain allowlist because its tolerance is denominated in DOT.

Resolve the storage layouts and constants a check uses from runtime metadata. Use migration state or a check-specific condition when a runtime change affects the check's assumptions. Runtime code hashes identify the runtime in preflight and reference evidence.

### Qualify a cross-pallet check

1. Identify a discrepancy the current checks miss and a healthy state that a stricter rule would reject. Trace the runtime's writers, hooks, adapters, cleanup and migrations. Specify the join key, units, defaults and phases where either side can lag. For asynchronous links, check each chain's local state separately. A cross-chain diagnostic needs correlated pins and evidence of the delivery boundary.
2. Record the genesis, finalized block number and hash, installed code and metadata hashes, and matching source revision. Include the execution runtime for upgrade transitions. If the relevant map is empty, find a second pin with active data.
3. Independently decode both sides at the same hash. Use plain maps and exact integer arithmetic, then compare affected keys and amounts as well as totals. Preserve a small SCALE fixture for [offline replay](../tests/runtime/polkadot-fixture.ts).
4. For a dynamic join, use [`defineProfiledCheck`](../src/invariants/storage.ts) with `keyedStorage` and the [FRAME guard](../checks/shared/frame-check.ts) where applicable. Watch both sides if orphans matter. Resolve runtime-specific semantics before decoding. Include one-sided and paired updates, removal and lifecycle transitions in the comparison. [Voting lock example](../checks/asset-hub/conviction-voting.ts) · [Fork and restart fixture](../tests/integration/chain.test.ts)
5. Start with a `general` check and no notification or signing routes. Inspect the [preflight outcome](operations.md#preflight-a-runtime-upgrade) even on exit code zero. Apply the [verification and performance criteria](v1-implementation-plan.md#verification-and-performance-acceptance) before routing alerts. Record evidence and limitations in the catalog and update the [inventory](invariant-coverage-inventory.md).

### Polkadot checks

For the full list of IDs by chain, see the [registry snapshot](../tests/__snapshots__/config.test.ts.snap). Each `available` list comes from the [registry](../checks/index.ts). The corresponding `invariants` list shows what the [example configuration](../config.example.ts) actually enables. Use [operator status](operations.md#check-service-and-monitor-health) for deployed results. The sections below describe selected predicates at specific runtime versions.

[Shared checks and messaging](#shared-checks-and-messaging) · [Balances and assets](#balances-and-assets) · [Governance and scheduling](#governance-and-scheduling) · [Asset Hub](#asset-hub) · [Relay](#relay) · [Collectives](#collectives) · [People](#people) · [Coretime](#coretime)

#### Shared checks and messaging

| Module and check ID | Chains | Predicate |
| --- | --- | --- |
| [`account-existence-references`](../checks/shared/system.ts) | All five | Every `System.Account` with a nonzero free, reserved, or frozen balance has a provider or sufficient reference. Reports a warning for rows with neither reference. |
| [`account-consumer-references`](../checks/shared/system.ts) | All five | An account with a consumer reference has a provider. [FRAME System 50.0.0](https://docs.rs/crate/frame-system/50.0.0/source/src/lib.rs) |
| [`total-issuance`](../checks/shared/total-issuance.ts) | All five | Reported native DOT issuance is within the configured tolerance of the sum of free and reserved account balances. [Issuance settings](operations.md#issuance-and-migration-checks) |
| [`disabled-validator-bounds`](../checks/shared/disabled-validators.ts) | All five | Every disabled validator index is within the active validator set. [FRAME Session 51.0.0](https://docs.rs/crate/pallet-session/51.0.0/source/src/lib.rs) |
| [`disabled-validator-order`](../checks/shared/disabled-validators.ts) | All five | Disabled validator indices are strictly increasing. [FRAME Session 51.0.0](https://docs.rs/crate/pallet-session/51.0.0/source/src/lib.rs) |
| [`asset-sufficient-accounts`](../checks/asset-hub/asset-sufficient-accounts.ts) | Asset Hub | For a trust-backed asset outside destruction, the recorded sufficient-account count is at most the recorded total account count. [FRAME Assets 55.0.0](https://docs.rs/crate/pallet-assets/55.0.0/source/src/lib.rs) |
| [`migration-health`](../checks/shared/migration-health.ts) | Relay, Asset Hub, People reference layouts | Report a stuck FRAME migration cursor. |
| [`migration-progress`](../checks/shared/migration-health.ts) | Asset Hub | Report a verified migration phase that has stopped progressing past its configured deadline. |

FRAME can store a nonce without retaining a provider or sufficient reference. This is why the existence check requires balance state.

At the Relay and Asset Hub [reference blocks](#generate-descriptors), both complete disabled lists were empty and all 764 trust-backed asset records met the recorded-counter bound.

The optional consensus checks cover the v2.7.0 reference layouts. The [relay module](../checks/relay/consensus.ts) covers authority lists, BABE epochs and slots, queued validator IDs, and the accumulation forwarding clock. The [parachain module](../checks/shared/parachain-consensus.ts) covers queued validator IDs, Aura initialization, and collator lists. The [forwarding module](../checks/shared/parachain-forwarding.ts) checks the relay clock on Collectives, Coretime, and People. [Collator selection storage rules](https://github.com/paritytech/polkadot-sdk/blob/master/cumulus/pallets/collator-selection/src/lib.rs) · [Relay fixtures](../tests/runtime/relay-checks.test.ts) · [Parachain fixtures](../tests/runtime/polkadot-checks.test.ts)

The block production checks use the installed Aura slot duration to reconcile the current slot with the timestamp and verify coverage for collator candidate deposits. The session check compares each key type and its raw bytes with the ownership index in both directions. All checks passed on Asset Hub at 24,253,190, Collectives at 10,309,206, Coretime at 5,683,050, and People at 13,409,369. [Block production checks](../checks/shared/parachain-block-production.ts) · [Session key check](../checks/shared/session-keys.ts)

Asset Hub and People v2.7.1 add authority-discovery keys to their Session bundles. The Session ownership check verifies both `aura` and `audi` keys and the queued-ID check reads the updated queue layout. At the finalized inventory pins the two checks matched independent reads of 75 Asset Hub bundles and 22 People bundles, with 14 unique queued validators on each chain. Upgrade fixtures defer while the old bytes remain and resume once the upgrade marker and new bundle bytes are present. [Session key check](../checks/shared/session-keys.ts) · [Finalized pins](invariant-coverage-inventory.md#finalized-inventory-on-13-december-2026)

The four parachains share checks for the unincluded segment's UMP and per-channel HRMP bandwidth, XCMP queue thresholds, and exact outbound page coverage. The XCMP check combines a per-recipient page count with an index bound check, so a page outside the half-open range cannot hide a gap. Pinned samples passed on Asset Hub at 24,252,265, Collectives at 10,309,051, Coretime at 5,682,895, and People at 13,408,439. [Parachain messaging checks](../checks/shared/parachain-messaging.ts)

`message-queue-integrity` checks that the service head reaches one reciprocal ring, that each book's ready range fits its page count, and that book message counts agree with all retained pages, including overweight pages. Pinned samples passed on Relay at 34,257,187, Asset Hub at 24,252,337, Collectives at 10,309,063, Coretime at 5,682,907, and People at 13,408,511. [Message queue check](../checks/shared/message-queue.ts)

The XCM checks validate allocated query IDs and positive trap counters on all five runtimes. The version-key check uses the advertised version on the reviewed runtimes and defers while the pallet's version migration is active. The parachains also check the alias limit, and Asset Hub checks the Kusama bridge's minimum fee factor. The cross-runtime checks passed on Relay at 34,257,217, Asset Hub at 24,252,427, Collectives at 10,309,078, Coretime at 5,682,923, and People at 13,408,601. The bridge check passed at Asset Hub block 24,252,469. [XCM checks](../checks/shared/xcm.ts)

#### Balances and assets

The [Asset Hub accounting module](../checks/asset-hub/accounting.ts) includes index deposit and asset freeze checks. Native holds use chain-specific reason layouts on all five references. Relay and Asset Hub also expose balance freeze reasons.

On all five reference layouts, `balance-holds-covered` checks each account’s reserved balance against the sum of its holds. `balance-restrictions-covered` checks its frozen balance against every lock and freeze. A missing account contributes zero. Both checks track account changes only for owners with a relevant hold, lock, or freeze row. [Balance checks](../checks/shared/balance-reasons.ts)

Proxy and Multisig checks use raw account ordering and group deposits by their recorded owner. Proxy uses the deployed declaration order for proxy types and compares the combined proxy and announcement deposits with reserved native balance. Multisig also requires the depositor to appear among the approvals. Multisig passed its samples across all five runtimes, as did Proxy on Relay and Coretime. [Proxy and Multisig checks](../checks/shared/proxy-and-multisig.ts)

Independent pinned reads reproduced the Proxy findings. Asset Hub block 24,253,094 had seven lists out of order, four lists with self-delegation and 681 accounts with recorded deposits above native reserves. Collectives block 10,309,188 had two accounts with reserve gaps, and People block 13,409,258 had five.

On the Asset Hub and People reference layouts, the asset holder checks reconcile each asset and account’s stored held balance with its individual holds and verify the trust-backed account exists for a nonzero held balance. On Asset Hub, the freezer check reconciles the stored frozen balance with the largest individual freeze. Both checks examine rows on either side of their respective join. [Holder checks](../checks/shared/asset-holder.ts) · [Asset Hub accounting](../checks/asset-hub/accounting.ts)

`asset-conversion-pools` checks that each pool pairs distinct assets, uses a unique registered LP asset ID below the next allocation, and that every fee row refers to a pool. It tracks the largest allocated ID independently of changes to the next ID. [Asset conversion check](../checks/shared/asset-conversion.ts)

The asset ledger checks verify references from accounts, approvals, metadata and reserves to their asset. For assets outside destruction they reconcile recorded account, sufficient-account and approval counters and require supply to cover account balances and any holds from the instance’s configured holder. Asset Hub has three ledger checks and People has two, one per pallet instance. [Asset ledger checks](../checks/shared/asset-ledger.ts)

#### Governance and scheduling

Treasury checks require the spend counter to exceed every allocated spend ID, verify each spend has a payout window, and resolve every local approval to its proposal. The checks passed at finalized Asset Hub block 24,252,193 and Collectives block 10,309,039. [Shared Treasury checks](../checks/shared/treasury.ts)

The referendum checks reconcile the retained ID range, metadata and queue references, and confirmation timing. Ongoing referendum tracks must appear in the instance's installed runtime track table. A completed referendum can still have queue entries. The checks passed at finalized Asset Hub block 24,252,923 and Collectives block 10,309,161. [Referendum checks](../checks/shared/referenda.ts)

`scheduler-integrity` verifies named tasks agree with their lookup entries in both directions. It also checks that every retry refers to an occupied agenda slot and has no more attempts remaining than the configured total for that task. [Asset Hub and Collectives scheduler check](../checks/shared/scheduler.ts)

At finalized Collectives block 10,308,924, the Scheduler check found two lookup entries with no task at their recorded slots and three agendas containing named tasks with no lookup entry. An independent read of all 15 agenda rows and both lookup rows reproduced the finding. All retry rows passed. [Reviewed lookup evidence](known-issues/collectives-stale-scheduler-lookups.md)

`preimage-integrity` checks each stored preimage’s Blake2-256 digest and decoded byte length. It requires stored bytes when the current request status names a length. A request-only update reuses the check result for unchanged preimage bytes. `whitelist-preimage-requests` accepts a positive pending request before the bytes arrive. [Shared preimage checks](../checks/shared/preimage.ts)

At finalized Relay block 34,256,938, all six whitelist entries had no row in either preimage request-status map. An independent pinned read of both maps at those six keys confirmed the result. The preimage integrity check passed on Relay, Asset Hub, and Collectives.

#### Asset Hub

On Asset Hub, [`alias-account-mappings`](../checks/asset-hub/alias-accounts.ts) checks both directions by collection and contextual alias. A stale stamp needs a retained mapping. Reproof can change ring and revision, and retirement releases both keys and the stamp. All three maps were empty at finalized block 24,421,270. Fixtures exercise retained aliases, missing and conflicting owners, removal and reuse.

On Asset Hub, `native-reserve-obligations-covered` compares each recorded Proxy or Multisig payer's reserved balance with their native holds plus their combined deposits from both pallets. At finalized block 24,346,347, preflight and an independent calculation agreed on 915 shortfalls across 3,034 payers. The separate hold, proxy and multisig predicates each passed for 193 of those payers. The isolated cold preflight took about 79 seconds and peaked at 3.0 GiB RSS. The check is opt-in. [Joint reserve check](../checks/shared/native-reserves.ts) · [Pinned runtime identity](invariant-coverage-inventory.md#finalized-inventory-on-13-december-2026)

Asset Hub staking checks reconcile bonded stashes, their ledgers and payees, staking holds for non-virtual stashes, and validator, nominator and virtual-staker counters. The DAP check resolves allocation keys against the reviewed recipient configuration. All checks passed at finalized Asset Hub block 24,253,376. The combined preflight process reported about 6.7 GiB RSS when it produced the result. [Staking and DAP checks](../checks/asset-hub/staking.ts) · [DAP budget configuration](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/asset-hubs/asset-hub-polkadot/src/staking/mod.rs#L122-L134)

The Delegated Staking check compares each agent's recorded total with the sum of its delegations, requires nonzero delegations with an existing agent, and verifies that agent and delegator roles are disjoint. The check passed at finalized Asset Hub block 24,253,459. [Delegated Staking check](../checks/asset-hub/delegated-staking.ts)

The opt-in `delegated-staking-hold-coverage` check compares each delegation with the native `StakingDelegation` hold on the same account. It also reports duplicate or orphaned holds for that reason. At finalized Asset Hub block 24,346,347, preflight and an independent scan of 32,730 delegations and 3,950,431 hold rows agreed on two delegations missing their hold. The isolated cold preflight took about 55 seconds and peaked at 5.6 GiB RSS. Continuous monitoring remains opt-in and requires a representative capacity measurement. [Delegation checks](../checks/asset-hub/delegated-staking.ts) · [Pinned runtime identity](invariant-coverage-inventory.md#finalized-inventory-on-13-december-2026)

The opt-in `delegated-staking-agent-stake-coverage` check resolves agent bonds to virtual staking ledgers and caps total stake, including unlocking amounts, at the agent's delegation total less pending slashes and unclaimed withdrawals. An agent can remain without a bond once its stakeable balance reaches zero. Preflight and an independent calculation passed at the same finalized pin for 217 agents, including 68 with unlocking stake. [Agent stake check](../checks/asset-hub/delegated-staking.ts)

The nomination pool check derives bonded accounts from the installed pallet ID, verifies the reverse lookup and member counts, and sums the bonded accounts' staking ledger totals, including unlocking stake. It passed at finalized Asset Hub block 24,253,507. [Nomination pool check](../checks/asset-hub/nomination-pools.ts)

The Asset Hub election checks compare the current round's retained voter and target page hashes with their raw SCALE values while an election is active. During the signed phase, the ranking must contain each current-round submitter exactly once, match their claimed score, and order scores from weakest to strongest. At finalized block 24,253,986 the election was off. The phase-transition fixture exercises active rounds, signed scores and cleanup. [Election checks](../checks/asset-hub/election.ts) · [Election fixture](../tests/runtime/asset-hub-checks.test.ts)

On Asset Hub, `voter-list-integrity` uses the runtime's bag thresholds and each voter's stored score. It walks each linked bag from its head, verifies reciprocal links and the tail, rejects repeated or unreachable nodes, and checks the stored node count. It passed at finalized Asset Hub block 24,253,885 and remains opt-in. [Voter list check](../checks/asset-hub/voter-list.ts)

On Asset Hub v2.7.1, `staking-voter-membership` requires every stored staking validator or nominator to have a voter node or a pending rebag entry. Preflight matched the independent scan of 556 validators and 27,869 nominators at finalized block 24,346,347. Fixtures cover queued insertions and cleanup. Reverse membership remains a pinned diagnostic because removal can leave a node for later rebagging after an election lock. [Voter membership check](../checks/asset-hub/voter-list.ts) · [Bags-list update paths](https://docs.rs/crate/pallet-bags-list/50.0.0/source/src/lib.rs)

The Asset Hub conviction voting checks require strictly increasing vote indices and distinct class lock IDs and report self-delegations. [Conviction voting checks](../checks/asset-hub/conviction-voting.ts)

The opt-in `conviction-voting-lock-coverage` check compares each account's maximum cached class lock with its `pyconvot` lock in Balances. It reports duplicate native voting locks and positive locks without a counterpart. The runtime profiles cover Asset Hub v2.7.0 and v2.7.1. At finalized Asset Hub block 24,346,347, an independent read of 12,667 class-lock rows and 4,270 native lock rows agreed with preflight. The 3,243 nonzero class-lock accounts matched their native locks. [Coverage check](../checks/asset-hub/conviction-voting.ts) · [Pinned runtime identity](invariant-coverage-inventory.md#finalized-inventory-on-13-december-2026)

On Asset Hub v2.7.1, `conviction-voting-referendum-tracks` verifies that each cast vote referencing a retained ongoing poll uses the poll's track. Completed polls can retain votes. Preflight agreed with an independent scan of 45,063 voting rows at finalized block 24,346,347. All 46 votes in that scan that referred to an ongoing poll matched its track. [Track check](../checks/asset-hub/conviction-voting.ts)

`asset-precompile-indexes` verifies Asset Hub’s foreign-asset mappings are inverse in both directions and that the next index exceeds every allocated index. The missing allocator uses the zero default. [Precompile index check](../checks/asset-hub/asset-precompiles.ts)

`vesting-schedule-bound` reads the schedule limit from installed runtime metadata. `vesting-lock-coverage` checks the native vesting lock at the relay height used by the reviewed Asset Hub v2.7.0 runtime. A synthetic one-block relay clock increase on the finalized Asset Hub 24,251,258 snapshot reevaluated 1,086 schedule rows without scanning a prefix. Both checks are opt-in. [Vesting checks](../checks/asset-hub/vesting.ts) · [Asset Hub runtime v2.7.0](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs#L338-L350)

On the pinned Asset Hub runtime, `psm-integrity` reconciles each instance's external asset count and verifies that debt belongs to an approved asset. It converts debt into external asset units and checks the combined obligation against each reserve account's balance. Locations that resolve to the same trust-backed asset share one balance. [PSM check](../checks/asset-hub/psm.ts) · [Asset Hub v2.7.0 PSM configuration](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs#L1196-L1216)

The Asset Hub Revive checks verify bytecode hashes, reconcile code metadata with contract and delegated-account references, and verify the original account mapping. Bytecode and address hashes update when their input rows change. Both checks passed at finalized Asset Hub block 24,253,828 and remain opt-in. The address map contained about 1.95 million rows at a nearby finalized block. The check retains a single mismatch count in addition to the monitor's raw checkpoint state. [Revive checks](../checks/asset-hub/revive.ts) · [Asset Hub v2.7.0 address mapper](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs#L1597-L1606)

`nft-ownership` and `uniques-ownership` reconcile Asset Hub collection and item ownership with their reverse indexes in both directions. They compare each recorded item count with a grouped count of the stored items and report items whose collection is missing. The NFT check also verifies references from collection metadata and configurations. [Ownership checks](../checks/asset-hub/nft-ownership.ts)

The Asset Hub bounty checks reconcile allocated IDs, descriptions, approvals, and curator fees, validate native child counts against the recorded counters and limit, and check the references and aggregate limits for multi-asset child bounties. All three checks passed at finalized Asset Hub block 24,252,820. [Bounty checks](../checks/asset-hub/bounties.ts)

#### Relay

The Relay history checks validate offence report references, retained historical session bounds, GRANDPA set-to-session coverage, and unique parachain validator indices within the matching full session set. All four passed at finalized Relay block 34,257,122. [Relay history checks](../checks/relay/history.ts)

On Relay v2.7.1, [`para-pending-availability`](../checks/relay/para-session-groups.ts) checks the para key, core and backing group against the current scheduling session. Session change drains pending candidates. An older relay parent is valid. Independent reads and preflight agreed on 42 candidates across 28 paras in session 14,361 at finalized block 34,314,682. The session had 80 cores and 80 groups. No `Registrar.PendingRefunds` entry appeared in the 7,100 finalized blocks ending at that pin.

On Relay v2.7.1, `para-session-validator-groups` reconciles the Scheduler's ordered validator groups against the retained `ParaSessionInfo` record for `ParasShared.CurrentSessionIndex`. The initializer applies the parachain session before copying the groups into that record. Preflight matched an independent read of all 80 groups in session 14,350 at finalized block 34,289,139. Fixtures cover group ordering, session rotation, and a missing current record. [Session groups check](../checks/relay/para-session-groups.ts) · [Initializer session order](https://github.com/paritytech/polkadot-sdk/blob/00e1348a3f01fd6e7857ac6b68d08329982fdf36/polkadot/runtime/parachains/src/initializer.rs)

On Relay, `mmr-peak-positions` derives the on-chain peak positions from the leaf count. Once BEEFY starts, its checks verify the current set’s session mapping and both commitment IDs and lengths. The root check recomputes the Merkle trees from the ordered Ethereum addresses derived from both authority lists and caches each root until its list changes. Both roots matched at finalized Relay block 34,257,791. [Relay MMR and BEEFY checks](../checks/relay/mmr.ts) · [Relay v2.7.0 BEEFY configuration](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/relay/polkadot/src/lib.rs#L414-L435)

At finalized Relay block 34,257,475, all current session key bundles resolved to their stored owners. An independent read of 2,995 bundles and 18,793 owner entries found 823 owner entries without corresponding bundle keys. Of these, 157 belonged to the retired ImOnline key type and 666 belonged to current key types. See the [historical evidence](known-issues/relay-stale-session-key-owners.md) for the current key types.

Relay staking forwarding checks that a complete buffered validator set is strictly ordered by account bytes and that the offence queue covers every page through its cursor. Both checks passed at finalized Relay block 34,257,502. [Staking forwarding checks](../checks/relay/staking-forwarding.ts)

The Relay parachain checks compare the ordered parachain list with live lifecycles in both directions, require retained validation-code hashes to resolve by key, and compare the active PVF vote list and map. The registry check passed at finalized Relay block 34,257,852. The validation-code and PVF checks passed at block 34,257,260. At block 34,257,260, the registrar deposit check found 21 managers whose Relay account reserves were below their recorded deposit totals. An independent read of 121 registrations and the corresponding manager accounts confirmed the counts. [Relay parachain checks](../checks/relay/paras.ts) · [Registrar currency configuration](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/relay/polkadot/src/lib.rs#L1321-L1328)

The Relay messaging checks reconcile active downward message pages, HRMP channel indexes and payloads, and the HRMP request list and sender counters. Both channel indexes must be strictly ordered. The checks reject empty or orphaned channel contents and duplicate request-list entries. The sender counter map must contain exactly the senders with pending requests. At finalized Relay block 34,257,309, DMP page coverage and HRMP channel reconciliation passed. The request list matched its map, but four sender counters exceeded their live request totals by one each. An independent read of 52 requests and 10 counters confirmed the mismatch. [Relay messaging checks](../checks/relay/messaging.ts)

On Relay v2.7.1, `native-reserve-obligations-covered` includes active Registrar deposits and those moved to `PendingRefunds` while offboarding. At finalized Relay block 34,289,139, the 21 shortfalls matched the independent calculation. The pending refunds map was empty at that pin. A fixture moves a deposit from active registration to pending refund, then verifies that removing the refund and reducing reserves together clears the obligation. [Joint reserve check](../checks/shared/native-reserves.ts) · [Registrar refund semantics](https://github.com/paritytech/polkadot-sdk/blob/00e1348a3f01fd6e7857ac6b68d08329982fdf36/polkadot/runtime/common/src/paras_registrar/mod.rs)

#### Collectives

On Collectives v2.7.1, [`native-reserve-obligations-covered`](../checks/shared/native-reserves.ts) adds each listed candidate's recorded deposit to holds, Proxy and Multisig obligations. Removing a candidate releases that obligation. Preflight and an independent scan at finalized block 10,337,359 found one candidate and 12 distinct payers. Both shortfalls were Proxy deposits with zero reserves. The shared-payer shortfall and refund cases are covered by fixtures.

The Alliance checks verify role membership and order, retirement notices, deposit owners, the motion roster and prime member, and agreement between active proposals and their vote records. The voting check treats duplicate votes and accounts recorded on both sides as findings. [Collectives Alliance checks](../checks/collectives/alliance.ts)

FellowshipCore and AmbassadorCore check that member evidence has a matching member and that proof and promotion timestamps are within the relay height recorded by Collectives. The three Salary instances compare claimant cycles with the recorded cycle and enforce the unregistered payout budget from the registration cutoff using the local clock. All five checks passed at finalized Collectives block 10,308,989. [Collectives member and salary checks](../checks/collectives/members-and-salary.ts) · [Fellowship relay clock](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/collectives/collectives-polkadot/src/fellowship/mod.rs#L206-L209) · [Ambassador relay clock](https://github.com/polkadot-fellows/runtimes/blob/v2.7.0/system-parachains/collectives/collectives-polkadot/src/ambassador/mod.rs#L212-L215)

Fellowship, Ambassador, and Secretary rank checks reconcile cumulative membership counts and both directions of the member indexes. They require a contiguous index at each populated rank and one entry per member for each rank through the member's own. [Ranked collective checks](../checks/collectives/ranks.ts)

On Collectives, `referenda-scheduler-alarms` verifies that an ongoing Fellowship or Ambassador referendum's recorded alarm points to the inline root-origin nudge call for its own instance and referendum ID. The original call comparison passed for all nine Fellowship alarms at finalized block 10,324,843. The Ambassador instance had no active alarms at that pin. A fixture verifies both instances, wrong calls and dispatch origins, rescheduling, and terminal cleanup. [Alarm check](../checks/collectives/referenda-alarms.ts)

Collectives checks compare Alliance proposal tickets with each owner's proposal hold and require Fellowship and Ambassador vote rows to reference a referendum in the matching instance. All three checks passed at finalized Collectives block 10,309,172. [Alliance proposal holds](../checks/collectives/alliance.ts) · [Collective vote references](../checks/collectives/ranks.ts)

#### People

The People Identity checks reconcile parent and sub-account associations in both directions, verify username assignment, pending and unbinding relationships, and enforce registrar ordering within judgements. The sub-account check compares associations as sets because `set_subs` can store repeated entries for the same parent. All three checks passed at finalized People block 13,408,217. [People Identity checks](../checks/people/identity.ts)

`identity-deposits-covered` compares each People account's reserved balance with its identity deposit, pending `FeePaid` judgements, and its recorded sub-account deposit. Full preflight and an independent calculation at finalized block 13,578,046 agreed on zero shortfalls for 3,119 identities, 332 sub-account rows and 138 pending fees. All 452 usernames used allocation and none were pending. A deposit-backed username records the amount. The suffix authority can change before expiry or removal, so the current authority cannot establish the original payer. Exclude that deposit from payer totals. [Identity deposit check](../checks/people/identity.ts)

The People Individuality checks reconcile the compound Coinage asset index, compare the key counter with stored keys, and require an existing commitment for each uploaded chunk page after the initialization migration. Commitments for future uploads are valid. All three checks passed at finalized People block 13,408,936. [People Individuality checks](../checks/people/individuality.ts) · [People initialization migration](https://github.com/polkadot-fellows/runtimes/blob/v2.5.1/system-parachains/people/people-polkadot/src/lib.rs#L177-L189)

#### Coretime

Coretime’s Broker checks compare reservations and auto-renewals with the limits in installed runtime metadata, verify auto-renewals are ordered by core index, and check that sold capacity stays within the offer. The region check requires a positive timeslice span and a nonzero core mask. [Broker checks](../checks/coretime/broker.ts) · [Broker storage definitions](https://docs.rs/crate/pallet-broker/0.30.0/source/src/lib.rs)

`broker-payouts-covered` compares recorded, unpaid private Coretime pool payouts with the free balance in the Broker's configured native pot. The check follows the pot account by exact key and treats history awaiting a revenue report as uncommitted. Preflight and the independent scan agreed at finalized block 5,711,485, which contained 141,343 history entries with zero payable claims. The fixture covers a payable claim, partial payment, and a missing pot. [Broker payout check](../checks/coretime/broker.ts) · [Coretime v2.7.1 wiring](https://github.com/polkadot-fellows/runtimes/blob/v2.7.1/system-parachains/coretime/coretime-polkadot/src/coretime.rs)

### Generate descriptors

Run `bun run generate:storage` after installing dependencies or updating a reference runtime. PAPI reads the SCALE metadata files listed in [its config](../.papi/polkadot-api.json). To add a runtime, capture its metadata at a pinned block, save the SCALE file under `.papi/metadata`, and register it with `bun ./node_modules/polkadot-api/bin/cli.js add <name> -f <file>`. Use `(await storageFor(descriptor)).checks(profile)` to create a check factory. Keep genesis, block, code hash, and metadata digest with the reference evidence. [PAPI codegen](https://papi.how/codegen/)

| Descriptor | Genesis | Reference block | Runtime code hash | Metadata BLAKE2-256 |
| --- | --- | --- | --- | --- |
| `assetHub` | `0x68d56f15f85d3136970ec16946040bc1752654e906147f7e43e9d539d7c3de2f` | [24,216,168](https://assethub-polkadot.subscan.io/block/0xfe20cf39964872059c525c9de86eac46f7feebf4121b89e6ebf546d8ae74592c) | `0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136` | `0xf7360939d38463a376ddd7e36e15b0caf6d4879c823c37b7309309928e496dfd` |
| `relay` | `0x91b171bb158e2d3848fa23a9f1c25182fb8e20313b2c1eb49219da7a70ce90c3` | [34,254,268](https://polkadot.subscan.io/block/0xeb3b144fd82f235f3a1e7b73802d739476832e4806e5d8b3cce40c2a18a35f13) | `0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b` | `0x04e5715789f29ba5d39bdf1eabe27572836acc603cfa22eddfe0e6390d9412c5` |
| `coretime` | `0xefb56e30d9b4a24099f88820987d0f45fb645992416535d87650d98e00f46fc4` | [5,681,457](https://coretime-polkadot.subscan.io/block/0x721e34be6fa7729005881ec3605c0f83b9fe1b8d89178761f757761292254d5c) | `0xb6bfe3e544de019e7a5abea2c4e9aefe62552ca188846653969a53aa46ab8dd1` | `0x34be96c6a1bd9a12319ca60504d58118db52e578be26bc634bb043d5e70b96ce` |
| `people` | `0x67fa177a097bfa18f77ea95ab56e9bcdfeb0e5b8a40e46298bb93e16b6fc5008` | [13,399,860](https://people-polkadot.subscan.io/block/0x2236dc90bbd3cb157170e99a969ebcfe81c658e3332e79d3822a57962816e04c) | `0x6f96c88d96d805c540ead12493eb85e69390050f146b784eb694efbf6b9828e3` | `0xb3ba5edac197202d05a6886156e85efc6b6413ca73641f3791cfa8bcd8ca37fd` |
| `collectives` | `0x46ee89aa2eedd13e988962630ec9fb7565964cf5023bb351f2b6b25c1b68b0b2` | [10,307,613](https://collectives-polkadot.subscan.io/block/0xcd686351b13609fe41dc7131912497ae8fa83527f8f926c81ef74f3ff6ffd87e) | `0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332` | `0x4bc863accafb1cd5307c534b22ce9b04521e23d70eb69a9c47baea89ea302d00` |

## Reactive SDK and incremental computations

### Raw state and storage atoms

Declare the exact keys and prefixes a supported runtime branch can read. Declare a map prefix for invariants that must include future entries, such as an account-balance sum. An exact-key declaration covers a missing value, and a child-trie declaration includes its child identifier. Evaluate only when the required state is available at the selected best block hash. On a fork, the SDK restores state and reevaluates against the replacement branch.

Keep raw bytes in ordinary maps, outside deep MobX observability. Use canonical content-based storage identities; distinct `Uint8Array` objects containing the same key must resolve to the same entry.

Create named MobX atoms lazily for observed addresses and observed collection membership. Reads call `reportObserved()`; changed bytes call `reportChanged()`. `createAtom` is the documented extension point for external data. [2]

Track absent-key reads too: creating a previously missing key must invalidate its readers. Prefix membership must react to additions and deletions. Cache decoded entries by storage address, raw-value version, and codec identity.

The store owns byte buffers; scripts must not mutate cached raw or decoded values. Reuse compatible decoded views across checks.

### Public computation API

Read a [`Value<T>`](../src/reactive/computed.ts) with `get()`. A [`ReactiveMap<K, V>`](../src/reactive/collection.ts) supports keyed reads with `get` and `has`, iteration with `keys` and `entries`, and incremental `map`, `filter`, `sum`, `count` and `reduceIncremental` operations. The typed storage factory returns a `bigint` count through a getter. The reactive map's `count` returns a `Value<number>`.

Named `computed` helpers are backed directly by MobX. Use `keys()` to inspect membership without reading the row values. Enumerating a collection has collection-wide cost. Iteration order may differ across snapshots and restores, so sort explicitly for order-sensitive calculations.

`reduceIncremental` requires explicit `initial`, `project`, `add`, and `remove` operations. Start from the empty accumulator and remove each entry's old contribution on replacement or deletion. Results must depend on the current contributions independently of their arrival order. Update cost depends on the reducer's operations.

For a large prefix whose contribution depends only on each row, use `storage.sumValues(name, { childTrie, prefix }, decode)`. The decoder receives the raw value and storage key, returns a `bigint`, and must be deterministic for the lifetime of the selected layout. The operator scans once when the branch starts. On a change it subtracts the decoded old bytes and adds the decoded new bytes. Its retained state is a total and a count of invalid rows. A decoder failure produces an execution error until the affected bytes are corrected or deleted. Use the reactive map operators for projections that read settings, other entries or derived values.

Use `storage.groupSums(name, descriptor, project)` when the decoded key and value determine the group and its totals. Return a canonical encoded group key and a vector of bigint contributions. The operator retains totals per group and tracks changes to each group independently. A missing group returns an empty vector, and `keys()` yields groups with at least one nonzero total. Project only from the supplied key and value. [Grouped asset account example](../checks/shared/asset-ledger.ts)

### Collection operators

Each observed collection entry has a cached projection and previous contribution. For a sum:

```ts
nextTotal = previousTotal - oldContribution + newContribution;
```

Insertion adds a contribution; deletion removes it and disposes the entry's subscriptions. Filters update both value and membership when their predicate changes.

A projection may read other reactive values. Changing one account normally affects one contribution; changing a shared exchange rate may affect every contribution that reads it. Costs follow affected dependencies.

Process changed entries through per-entry indexes, not repeated full collection scans. Coalesce each entry's changes to its final value for the accepted transition. Publish aggregate changes after their contribution updates settle.

### Cache lifetime and error handling

MobX suspends unobserved computeds. Keep active invariant roots and projection nodes observed through lifecycle-owned subscriptions. Dispose them when entries disappear, branches change, or checks unload. Avoid global `keepAlive` settings. [1]

Derived calculations must be synchronous and deterministic. Asynchronous network calls belong outside the graph. Runtime identity, migration markers, block context, and immutable configuration are explicit inputs.

Capture reaction/projection errors explicitly. A failed contribution invalidates its dependent check; the previous aggregate must not be presented as a successful current result. MobX's default reaction error logging is insufficient for this service. [14]

### Dependency provenance

Expose `explain(value)` and `rawDependencies(value)` using direct links recorded at SDK reads and links already present in the incremental indexes. Use public MobX dependency inspection to verify tracking on small fixtures. Its eager tree traversal makes it unsuitable for bounded production diagnostics. An aggregate maintained through callbacks needs explicit links to its contributions. [3]

Provenance includes:

- Aggregate to source collection membership and contributing projections.
- Projection to its reactive reads.
- Storage atom to its raw storage address.
- Runtime/migration selectors to their underlying control keys.
- Explicit metadata, block, and configuration inputs where these are not raw storage values.

Include prefix-membership dependencies so an explanation accounts for future keys. Do not copy complete transitive key sets into every node. Inspect large graphs lazily with output limits, and use public APIs rather than MobX internals or production `spy` instrumentation.

## Runtime-aware invariants

### Runtime context

Expose observable runtime context containing chain identity, installed code hash, `specName`, `specVersion`, metadata identity, relevant pallet storage versions, and migration control state.

Distinguish code installed in a block's post-state from the code that executed that block when the distinction matters. Code installation, upgrade-hook execution, and multi-block migration completion are separate phases. Runtime adapters must establish the valid storage layout from current-state markers; a new `specVersion` alone is insufficient. [15]

Cache metadata/codecs by identity. At layout transitions, retain explicitly selected old/new codecs only where the invariant needs them. Do not decode mixed-schema storage with whichever metadata was most recently fetched.

The storage binding compares the metadata for each declared dependency across upgrades, including its storage prefix, key hashers, key and value types, and any default the check uses. Type IDs are local to each metadata version, so the binding compares type structure. The shared issuance check assumes that `System.Account` remains the native balance account store across upgrades. An incompatible storage layout produces `unsupported` while raw replication continues. [Issuance check](../checks/shared/total-issuance.ts) · [Runtime upgrade preflight](operations.md#preflight-a-runtime-upgrade)

### Two-stage invariant definition

`select()` is reactive and reads only runtime/control-state inputs. It runs before affected collection decoding. Its branch key incorporates the invariant revision and relevant runtime/layout/codec identity. Build once per branch. [Invariant definition](../src/invariants/definition.ts) · [Outcome schema](../src/types.ts)

Example selector using chain-specific profiles. Only an explicitly stable phase selects stable accounting:

```ts
type AccountingPhase =
  | { kind: "stable"; layout: "legacy" | "current" }
  | { kind: "pending" | "migrating" | "stuck"; id: string }
  | { kind: "unknown" };

const totalIssuance = defineInvariant("error", {
  revision: "1",

  declare(runtime, codecs) {
    const profile = issuanceProfiles.match(runtime, codecs)
    if (!profile) return { kind: "unsupported", reason: "Unknown storage layout" }

    return {
      controls: profile.controls,
      data: profile.data,
      select(ctx) {
        const phase = profile.accountingPhase(ctx)
        if (phase.kind === "unknown") {
          return { kind: "unsupported", reason: "Unknown migration state" }
        }
        if (phase.kind !== "stable") {
          return { kind: "deferred", migrationId: phase.id, reason: phase.kind }
        }
        return {
          kind: "run",
          key: profile.branchKey(phase),
          build: profile.stableCheck(phase.layout),
        }
      },
    }
  },
})

export default { totalIssuance }
```

The declaration covers the raw keys and prefixes needed by the candidate branches, including migration source and destination stores. The runner verifies coverage at the target hash before applying changes, then calls the selector against the applied controls. Inspect the current selector with `rawDependencies(runner.selection(id), limits)` when a declaration matched. Profiles supply expected storage descriptors, phase detection, codecs and accounting rules. The example does not assume a universal migration identifier or runtime version.

### Reference issuance calculation

This simplified graph assumes exact equality. The [registered DOT check](../checks/shared/total-issuance.ts) applies the [configured tolerance](operations.md#issuance-and-migration-checks).

```ts
const accounts = ctx.storage.map(profile.accounts)
const issuance = ctx.storage.value(profile.totalIssuance)

const accountTotal = accounts.sum("account-total", profile.balanceOf)
const difference = ctx.computed("issuance-difference", () =>
  issuance.get() - accountTotal.get(),
)

return ctx.computed("issuance-result", () => expect(difference.get()).toEqual(0n))
```

The profile must verify the real account store and accounting formula for the chosen chain/runtime. Document which balances, temporary stores, and adjustments count, and which fields overlap. Do not assume every balance-looking field is additive.

## Multi-block migrations

### Detect current phase from state

Implement runtime-specific migration adapters. For supported FRAME runtimes, `pallet-migrations` exposes persistent cursor/progress state and completed migration records. Other pallets can use different mechanisms. Detect the deployed runtime's actual interface rather than assuming every chain has the latest SDK API. [16]

Normalize phases such as `pending`, `running`, `complete`, `stuck`, and `unknown`.

Completion requires the migration's documented state predicates: target storage versions, completion records where meaningful, and any necessary postconditions. Cursor disappearance alone is insufficient; the SDK includes failure handling that can clear it. An empty affected-prefix list can also mean unknown coverage. [16]

Events supplement diagnostics. They are not required to recover phase after a gap or a fresh snapshot.

### Per-invariant behavior

Every affected invariant chooses one of two approaches:

1. **Evaluate during migration.** Use a reviewed transitional formula and explicit codecs for each layout. For copied accounts, use the migration's authoritative ownership/progress markers to avoid counting both representations.
2. **Defer during migration.** Stop evaluating the affected mathematical assertion, retain its control-state dependencies, and continue applying/persisting every raw state update.

Unaffected invariants continue normally. An unknown migration affecting a check produces `unsupported` or a known explicit deferral, never an assumed pass.

`deferred`, `unsupported`, and `execution-error` do not authorize an accounting-triggered pause or resolve a current violation. A subsequent evaluated pass resolves the incident. If a fork orphans the source block, the core preserves the observed violation with its block hash and records the replacement branch’s outcome separately.

### Resume and monitor progress

When completion is established, dispose obsolete branch resources, build the selected stable branch from the current snapshot, and perform one full calculation over its affected data. This includes changes received while the check was deferred. Then resume incremental updates.

Define separate invariants for explicit stuck markers and profile-configured progress deadlines. Persist observation history where needed, label unknown start times after recovery, and avoid treating missed events as evidence of failure.

The `migration-progress` check warns when a verified progress deadline expires. Accounting still requires verified completion before it resumes. Use runtime markers to establish completion.

[1]: https://mobx.js.org/computeds.html "MobX computed caching and suspension"
[2]: https://mobx.js.org/custom-observables.html "MobX custom atoms"
[3]: https://mobx.js.org/analyzing-reactivity.html "MobX dependency inspection"
[14]: https://mobx.js.org/reactions.html "MobX reaction scheduling, errors, and disposal"
[15]: https://paritytech.github.io/polkadot-sdk/master/src/frame_executive/lib.rs.html "FRAME runtime upgrade execution"
[16]: https://paritytech.github.io/polkadot-sdk/master/src/pallet_migrations/lib.rs.html "FRAME multi-block migration state and failure handling"
