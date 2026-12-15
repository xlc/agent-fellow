# Runtime pallet coverage inventory

Track remaining coverage here, one row per pallet name. The five Polkadot runtimes come from the [genesis registry](../checks/index.ts) and [PAPI configuration](../.papi/polkadot-api.json). Count each `(chain genesis, metadata pallet name)` separately. For example, each Collectives salary instance needs its own binding and lifecycle evidence. The 129 distinct names below represent 233 instances across the five runtimes.

| Runtime | Metadata fixture | Pallet instances | With storage | With a registered check's declared data read |
| --- | --- | ---: | ---: | ---: |
| Asset Hub | [asset-hub.scale](../.papi/metadata/asset-hub.scale) | 70 | 61 | 44 |
| Relay | [relay.scale](../.papi/metadata/relay.scale) | 61 | 57 | 24 |
| Collectives | [collectives.scale](../.papi/metadata/collectives.scale) | 40 | 35 | 29 |
| People | [people.scale](../.papi/metadata/people.scale) | 41 | 36 | 21 |
| Coretime | [coretime.scale](../.papi/metadata/coretime.scale) | 21 | 18 | 14 |
| **Total** | | **233** | **207** | **132** |

**Existing data read** means that at least one registered check declares a data key or prefix matching a storage entry in that pallet on the checked-in reference metadata. The audit instantiated the registry against the recorded v2.7.0 runtime identities. A dash means no matching data read. Control-only watches, runtime API calls and constants are outside this column. A declared read provides a starting point for reviewing predicates. Check availability, evaluation, and live deployment must be established separately. All parachains means Asset Hub, Collectives, People and Coretime. [Reference runtime identities](../checks/shared/reference-runtimes.ts) · [Registered predicates](writing-invariants.md#polkadot-checks)

Of the 207 storage-bearing instances in the fixtures, 75 have no declared check data read. A further 26 instances [declare no storage](#pallets-without-declared-storage).

The last column in the pallet tables tracks outstanding work. A check can read a pallet on a later runtime even if this reference audit shows a dash. For example, the Relay validator group check targets v2.7.1. See [how to qualify a relation](writing-invariants.md#qualify-a-cross-pallet-check) and [how to refresh this inventory](#refresh-the-inventory).

## Evidence still needed

The [V1 plan](v1-implementation-plan.md#2-expand-invariant-coverage) sets the active work order and acceptance criteria. Governance-related rows are deferred until the upstream changes are released. The [check catalog](writing-invariants.md#polkadot-checks) records the scope of prior measurements. A successful decode or an empty map alone leaves a relation unverified.

## Finalized inventory on 13 December 2026

Each RPC returned the expected genesis. All five pins used spec version `2007001` and matched the published v2.7.1 code hashes. The finalized metadata contains 239 instances, of which 212 declare storage. The table above continues to describe the checked-in fixtures. [Published runtime identities](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.7.1)

| Runtime | Finalized block hash and height | Metadata hash | Code hash |
| --- | --- | --- | --- |
| Asset Hub | `0xdca9546dc911faa17d0abd6103e855b2a640e05c18d16a67ff01c6c0f961bc9d` · 24,346,347 | `0x48fbfb5f5e5c125cc12815e63c0b9ecfd09b4925ee5d36684428c41e9f6d2665` | `0x5b9c371580ba56cbd513442d2b47008edfd90902b7912596c7ff765e5ad50ce4` |
| Relay | `0x8ae60dcabe912de45f961b2a2b3e953b876cabdca85be086f7750ea6ff6f1b65` · 34,289,139 | `0x02563f27127799bf51e57a6638c4dbca9c8c8be5f69b6dcb9dedbc4a14031540` | `0xc4ccdfaab6c20220f4a0aecaa28123370a162a66b13235cb614c80fdefa0f545` |
| Collectives | `0x0ef52b187224b9ccb612f94ad5cd3d1c5fb87de48afc8757aa1a3b706756623d` · 10,324,843 | `0x879e230e6d4ab3c5b291b4250dff345318fc0b2fadbf086601f9cf040059004d` | `0x677c37ba6c04a28e4385000e6e1c2e4aa31fd6e0a4c30c9c7c69fabb503ab981` |
| People | `0x43d59b6ee8f7ad1ed305f78ea2fe4caa6112c2ed47d155872e2f4fb15c052307` · 13,502,951 | `0xcd61678f5d1261ef576688430ed91d426d8aafc197c1053098ec2ffd8497304f` | `0x6cdccc98a5b2d94a626dbd07b2279c42d859c7642fe2ee65dcdde3051e5c496d` |
| Coretime | `0x56312a2ac986376b44600ae3613d1119d90a8aae0738ba5501b2e158f57569a3` · 5,698,794 | `0x1c562e1949a9ce25bc2c5354bbd22d68f8bba521742e7de2a48a2e04aa7d7910` | `0x46d7aac8153ce7e453c2ce65d150bb23c827af3e5707db23e2a3c09a6103ba79` |

| Added pallet instance | Runtime | Next coverage to qualify |
| --- | --- | --- |
| `AuthorityDiscovery` | Asset Hub, People | Match current and next authority keys to their own runtime's Session stages independently of Relay. |
| `StakingPointsConverter` | Asset Hub | Replay a service points update through the configured converter into Staking, including a service with zero points. |
| `ValidatorCollators` | Asset Hub, People | Trace received validator sets and drawn collator rotations into Session and Aura. Cover the disabled mode, incomplete or stale inputs, and report settlement on each chain. |
| `ValidatorSetAnnouncer` | Asset Hub | No declared storage. Replay announcement eligibility and routing through the configured validator-set and cross-chain message producers. |

Relay added `Registrar.PendingRefunds`. The comparison also found changed layouts for `System.Events`, `Session.QueuedKeys`, and `Session.NextKeys` on Asset Hub and People, and for `Parameters.Parameters` on Asset Hub.

## Shared storage-bearing pallets

| Pallet | Present on | Existing data read | Next coverage to qualify |
| --- | --- | --- | --- |
| `AccumulateForward` | Relay, Collectives, People, Coretime | Relay, Collectives, People, Coretime | Replay a delayed and batched forward. Confirm each configured local or relay clock and what the stored marker actually acknowledges. |
| `AssetConversion` | Asset Hub, People | Asset Hub, People | Resolve each active pool pair to its configured asset instances and LP asset. Replay initial liquidity and final withdrawal before requiring any minimum pot balance. |
| `AssetRate` | Asset Hub, Relay, Collectives, People | — | Trace configured consumers and asset-kind conversion. Exercise a rate change and removal while a consuming obligation exists. Treat entries for remote assets according to the converter. |
| `Assets` | Asset Hub, People | Asset Hub, People | Verify the holder composition, account existence reasons and recorded deposit payer across touch, refund, and destruction. Reconcile only components counted by the chosen instance. |
| `AssetsHolder` | Asset Hub, People | Asset Hub, People | Extend holds-to-ledger coverage to each configured reason producer. Exercise a move, release, and legitimate destruction cleanup. |
| `Aura` | All parachains | All parachains | Reconcile active authorities with the deployed Session key path after rotation. Replay queued keys, first block and a session boundary. |
| `AuraExt` | All parachains | — | Trace cached authorities and relay-slot timing against `Aura` and `ParachainSystem`. Replay the boundary where cached and active authorities can differ. |
| `Authorship` | All five | — | Replay the consensus digest to author resolution and the configured downstream reward or collator update. Check `Author` lifetime before designing a state predicate. |
| `Balances` | All five | All five | Asset Hub reconciles voting locks, delegation holds, and joint Proxy and Multisig reserves against the native account store. Qualify additional reason owners and accounting buckets separately. [Joint reserve check](../checks/shared/native-reserves.ts) |
| `Bounties` | Asset Hub, Relay | Asset Hub | Resolve approvals and child obligations to the originating bounty and verify deposit or pot backing by lifecycle. Confirm which Relay paths are active. |
| `ChildBounties` | Asset Hub, Relay | Asset Hub | Reconcile parent IDs, live child counts and curator fees by payout state. Exercise mixed storage versions and parent close. |
| `Claims` | Asset Hub, Relay | — | Reconcile `Total` with the live `Claims` map and verify vesting, signing and preclaim references by lifecycle. Trace minting or migration wiring before joining claim balances to native issuance. |
| `CollatorSelection` | All parachains | All parachains | Qualify candidate deposits outside Collectives. Replay author credit, removal and Session rotation. |
| `ConvictionVoting` | Asset Hub, Relay | Asset Hub | Asset Hub class locks and ongoing vote tracks matched independent reads. Qualify the Relay configuration, terminal-state lifecycle, and tally inputs separately. [Asset Hub checks](../checks/asset-hub/conviction-voting.ts) |
| `DelegatedStaking` | Asset Hub, Relay | Asset Hub | Asset Hub's reason-specific hold check and virtual-agent ledger bound agreed with independent scans at the finalized pin. Review retained Relay rows and enabled paths before porting. [Asset Hub checks](../checks/asset-hub/delegated-staking.ts) |
| `Indices` | Asset Hub, Relay | Asset Hub | Trace stored deposit payers and permanent indices. Compare qualifying amounts against native reserves and cover transfer, free, and permanent conversion. |
| `MessageQueue` | All five | All five | Exercise routed enqueue, overweight retention, and service or drop. Attribute a message to the configured origin and delivery path before requiring any persistent cross-store match. |
| `MultiBlockMigrations` | Asset Hub, Relay, People | — | Already used as a control. Pin start, progress, interruption and completion. For every affected predicate prove which pallet version and postconditions authorize resumption. |
| `Multisig` | All five | All five | Extend joint reserve coverage beyond Asset Hub and Relay after verifying the depositor and refund path. Exercise cancellation and execution separately. |
| `NetworkSuffix` | Asset Hub, People | — | Replay suffix-dependent alias or location resolution against local consumers. Apply the installed value only where the runtime explicitly says older registrations follow it. |
| `NominationPools` | Asset Hub, Relay | Asset Hub | Recompute member and pool obligations using the configured staking adapter. Cover unlocking, pool destruction and reward pots, and review any retained Relay state separately. |
| `OriginRestriction` | Asset Hub, People | — | Replay usage consumption, reset, and the downstream alias or origin-gated action. Derive any state bound from the configured key and rate window. |
| `ParachainInfo` | All parachains | — | Compare local `ParachainId` with the configured XCM location and node identity at the same pin. Test a wrong ID and preserve the runtime-specific location encoding. |
| `ParachainSystem` | All parachains | All parachains | Join local channel limits and relay anchoring with `XcmpQueue` and `AuraExt` at proven lifecycle boundaries. Include empty queues and delayed relay-parent inclusion. |
| `Parameters` | Asset Hub, Relay, Collectives, People | — | Inventory each parameter's consumer, default, and allowed range. Replay live changes and verify each affected check or runtime obligation uses the value in force for that block. |
| `PolkadotXcm` | All parachains | All parachains | Review authorized aliases and live deposit or lock obligations against their configured backing. Replay a version change and origin conversion, with pending notifications allowed. |
| `PoolAssets` | Asset Hub, People | Asset Hub, People | Match allocated LP asset IDs to `AssetConversion` and its configured lifecycle. Exercise creation and last withdrawal and allow valid states outside that allocator's remit. |
| `Preimage` | Asset Hub, Relay, Collectives | Asset Hub, Relay, Collectives | Qualify request ownership by hash across Scheduler, Referenda and Whitelist wherever wired. Exercise pending bytes, other request owners, and lazy status conversion. |
| `Proxy` | All five | All five | Verify payer, type layout and deposit release on Collectives, Coretime and People before extending joint reserve coverage. |
| `Referenda` | Asset Hub, Relay | Asset Hub | Trace deposits, preimage references and Scheduler alarms by referendum state. Add Relay bindings with migration and terminal-state fixtures. |
| `Scheduler` | Asset Hub, Relay, Collectives | Asset Hub, Collectives | Qualify Asset Hub alarms and request ownership through servicing, retries and retained unavailable tasks. Port agenda and lookup checks to Relay once its bindings pass. |
| `Session` | All five | All five | Asset Hub and People v2.7.1 key ownership and queued IDs have been verified with the new authority-discovery layout. Qualify joins to downstream authorities and retained sessions around rotation and key retirement. [Session checks](../checks/shared/session-keys.ts) |
| `Staking` | Asset Hub, Relay | Asset Hub | Audit each runtime's active and retained state separately. Reconcile bonded ledger and voter roles where applicable, and verify when forwarding owns the current Relay validator view. |
| `System` | All five | All five | Extend account references only from proven sources and reconcile reserve, hold and lock obligations at the account key. Exercise runtime identity around upgrades. |
| `Timestamp` | All five | All parachains | Verify its runtime role in Aura or BABE and in Asset Hub issuance timing. Exercise normal slot advance and a valid missed slot. |
| `TransactionPayment` | All five | — | Derive multiplier bounds from the configured updater and replay fee charging, refund and credit settlement. Include alternate-asset and gas paths only where wired. |
| `Treasury` | Asset Hub, Relay | Asset Hub | Reconcile active proposal deposits and spend windows with configured currencies and paymasters. Exercise pending, paid, failed, and voided payouts. |
| `Vesting` | Asset Hub, Relay | Asset Hub | Compare unvested amount with the matching lock under the chain's clock. Cover delayed unlock and prove whether Relay vesting records are active or retained. |
| `VoterList` | Asset Hub, Relay | Asset Hub | Asset Hub verifies that every staking voter has a node or is queued. A reverse scan remains diagnostic because a locked removal can leave a node until auto-rebagging. Review Relay independently. [Voter membership check](../checks/asset-hub/voter-list.ts) |
| `Whitelist` | Asset Hub, Relay | Asset Hub, Relay | Combine provable request owners by hash. Replay deferred dispatch expiry, whitelist admission and request release before narrowing the candidate set. |
| `XcmpQueue` | All parachains | All parachains | Confirm which channel IDs and capacity limits mirror `ParachainSystem`; replay channel close and queued page drainage without requiring immediate equality. |

## Asset Hub storage-bearing pallets

| Pallet | Existing data read | Next coverage to qualify |
| --- | --- | --- |
| `AhOps` | — | Trace `RcLeaseReserve`, `RcCrowdloanContribution`, and `RcCrowdloanReserve` to the recorded local payer or beneficiary. Check each refund and migration phase before claiming native reserve backing. |
| `AliasAccounts` | Yes | Verify a nonempty retained mapping at a finalized block and check consumers such as Pgas where the runtime binds them. |
| `AssetsFreezer` | Yes | Check the asset account and reason-specific freeze writers in addition to the stored maximum. Exercise removal of the largest freeze and asset destruction. |
| `AssetsPrecompiles` | Yes | Resolve each live foreign-asset precompile mapping to `ForeignAssets.Asset`; qualify mapping retention across destruction and address reuse. |
| `AssetsPrecompilesPermit` | — | Replay permit nonce progression in its configured asset and owner namespace. Verify approvals and nonce changes together for success and rollback. |
| `Dap` | Yes | Check configured recipient accounts and staking issuance flow from matching balance changes. Confirm rounding, deferred distribution, and retained budget obligations first. |
| `DotnsGateway` | — | Reconcile alias registration, account alias and name ownership maps according to the registration lifecycle. Join alias and allowance consumers only once the identity types and expiry rules match. |
| `ForeignAssets` | Yes | Reconcile registry entries consumed by precompile mappings, XCM or Psm using exact local location conversion. Exercise destruction and location-version changes. |
| `MembersSubscriber` | — | Reconcile local ring roots, collection generations, and purge work against local consumers. Replay a replacement generation and out-of-order notification handling; remote People state belongs in coordinated validation. |
| `MultiAssetBounties` | Yes | Resolve accepted asset kinds and curator deposits to the configured ledger or payer. Cover pending payout and failed payout state before checking pot backing. |
| `MultiBlockElection` | Yes | Trace snapshot round and phase changes through Signed, Verifier and Staking. Qualify where the active snapshot retains candidate or voter state. |
| `MultiBlockElectionSigned` | Yes | Join current-round submission metadata with backing pages and any reserved deposit or pending refund. Exercise cleanup of the previous round. |
| `MultiBlockElectionVerifier` | — | Resolve queued solution pages and score against the selected round and verifier status. Replay partial verification and clearing before comparing whole solutions. |
| `Nfts` | Yes | Reconcile collection and item deposits with the recorded payer where applicable; cover pending swaps, approvals, force changes and destruction independently of owner indexes. |
| `Pgas` | — | Resolve claimed gas aliases using the configured alias and asset adapters. Replay initial claim, reuse and accounting through Revive or transaction fees. |
| `Psm` | Yes | Recheck collateral after a rate or location conversion change, and distinguish an approved asset with zero debt from a live reserve obligation. |
| `Revive` | Yes | Audit native and configured asset deposits, deletion queues, and any raw or child-trie state along with code references. Keep receipt or fee checks in replay until the settlement contract is known. |
| `SnowbridgeSystemFrontend` | — | Verify how export operating mode gates the locally configured route. Replay mode transitions and rejected sends with queue effects inspected at the same block. |
| `StakingRcClient` | Yes | Define local report cursor and completeness semantics and trace the source from Staking. Replay partial batches, replacement and final flush. |
| `ToKusamaXcmRouter` | Yes | Check local bridge route identity and fee state used by XCM. Replay route state changes with failed and successful local queueing. |
| `Uniques` | Yes | Map class, item and metadata deposits to qualifying payers. Exercise deposit transfer, force-issued instances and cleanup. |

## Relay storage-bearing pallets

| Pallet | Existing data read | Next coverage to qualify |
| --- | --- | --- |
| `Auctions` | — | Reconcile live auction reservations and winning entries with the recorded payer and any `Slots` lease transition. Check whether surviving records are active or historical before imposing a bound. |
| `AuthorityDiscovery` | Yes | Match active and next discovery keys to the corresponding `Session` or forwarding stage. Replay key rotation and a retained former key. |
| `Babe` | Yes | Relate the current authority and epoch to the configured active session and clock. Replay a skipped epoch and session-delayed transition. |
| `Beefy` | Yes | Extend the existing leaf authority checks with the applicable `Session`/set mapping and staged set transition. |
| `BeefyMmrLeaf` | Yes | Compare current and next commitments at the runtime boundary where they are produced. Use replay to validate leaf construction from the configured source state. |
| `Configuration` | — | Validate active and pending configuration by effective session and trace bounds consumed by `ParaScheduler` and `Hrmp`. Include a pending config and a deliberate consistency bypass. |
| `Crowdloan` | — | Resolve live fund records, contributor state and `Slots` obligations by refund phase. Inventory raw or child storage during source review. Use the existing child-trie policy to choose between continuous checks and offline diagnostics. |
| `Dmp` | Yes | Join live queues with eligible `Paras` lifecycles and verify lazy deletion across offboarding. Exercise empty queues and retained heads. |
| `FastUnstake` | — | Trace queue and head to eligible `Staking` ledgers and the actual reserve or hold reason. Replay successful, rejected, cancelled and already-withdrawn requests where supported. |
| `Grandpa` | Yes | Check authority staging against the correct Session epoch and set-to-session history. Preserve forced changes and retention windows. |
| `Historical` | Yes | Reconcile retained session ranges with consumers such as offences, identifying which older requests use pruning or proof paths. |
| `Hrmp` | Yes | Extend channel and request checks to participating `Paras` lifecycles and verified deposit payers. Cover open, accept, close and offboard transitions. |
| `Initializer` | — | Replay session-change buffering and drain against `Session`, `ParasShared` and `ParaScheduler`. Allow a valid buffered session to precede application. |
| `Mmr` | Yes | Validate a representative root update and leaf provenance with runtime replay, bounded by retained nodes and off-chain storage availability. |
| `Offences` | Yes | Prove linkage from active reports to retained Session data or forwarding pages. Replay a duplicate report and a report whose session has been pruned. |
| `OnDemand` | — | Trace orders and credits to eligible paras and assigned supply; reconcile revenue or credit backing only where ownership and settlement are represented locally. |
| `ParaInclusion` | — | Pending candidate core and group bounds are covered on Relay v2.7.1. Verify claim queue assignment and backing timing through timeout and reassignment. [Pending availability check](../checks/relay/para-session-groups.ts) |
| `ParaInherent` | — | Check transition-scoped included candidates and votes in a replay with `ParaInclusion` and `ParasDisputes`. Identify marker lifetime before attempting a durable join. |
| `ParaScheduler` | — | Relay v2.7.1 reconciles all validator groups with the current retained parachain session. Audit core descriptors, schedules, and inclusion across reuse. [Session groups check](../checks/relay/para-session-groups.ts) |
| `ParaSessionInfo` | — | Current validator group linkage is covered. Derive dimensions and index bounds for retained candidate sessions and audit session-specific key mappings. [Session groups check](../checks/relay/para-session-groups.ts) |
| `Paras` | Yes | Extend the code bucket check to reference counts only after enumerating current, future and retained code owners. Verify registrar and messaging lifecycle transitions. |
| `ParasDisputes` | — | Resolve disputes and backers to the same retained session and candidate domain. Exercise pruning or late arrival before requiring a counterpart. |
| `ParasShared` | Yes | Relate active indices and keys to the correct retained para session. Exercise pending session changes and distinct candidate and scheduling parents. |
| `ParasSlashing` | — | Check queued participant indices against the recorded validator count and `ParaSessionInfo`, then trace delivery to Offences or forwarding where configured. |
| `RcMigrator` | — | Match account entries, counters, and completion markers within the local migration. Trace storage creation and cleanup; verify migrated balances with pinned transition evidence using the existing data boundary. |
| `Registrar` | Yes | Relay v2.7.1 joint reserves include live registration and pending-refund deposits. Join active registrations to `Paras` only at lifecycle points that require both. [Joint reserve check](../checks/shared/native-reserves.ts) |
| `Slots` | — | Reconcile current leases and their deposit owners with the phase-specific `Paras` lifecycle and reserve records. Exercise expired leases and retained history. |
| `StakingAhClient` | Yes | Check local active and buffered set application to Session and offence queue progress. Keep remote report matching in coordinated validation. |
| `XcmPallet` | Yes | Qualify Relay-specific query, trapped-asset and deferred version lifecycles, then join any supported local backing to the appropriate currency adapter. |

## Collectives storage-bearing pallets

| Pallet | Existing data read | Next coverage to qualify |
| --- | --- | --- |
| `Alliance` | Yes | Reconcile motion roster authority with the roles that the hook exports and recorded membership deposits with their backing. Replay retirement notice and removal. |
| `AllianceMotion` | Yes | Extend the Alliance roster and proposal ticket checks through the configured membership and hold hooks. Exercise a membership change during an active proposal. |
| `AmbassadorCollective` | Yes | Join the rank expected by `AmbassadorCore` and retained vote references by phase. Exercise promotion and disqualification. |
| `AmbassadorCore` | Yes | Verify membership and rank synchronization with `AmbassadorCollective`, using the verified relay clock for evidence timing. |
| `AmbassadorReferenda` | Yes | Scheduler alarm ownership is covered by replay. Match live decision and submission deposits to the payer where supported. [Alarm check](../checks/collectives/referenda-alarms.ts) |
| `AmbassadorSalary` | Yes | Verify the eligibility and rank snapshot at claim registration and funding for unpaid claims if represented. Exercise a later membership change. |
| `AmbassadorTreasury` | Yes | Follow spend asset kind through the configured `AssetRate` and paymaster. Check balance backing only for obligations that are local to this chain. |
| `FellowshipCollective` | Yes | Compare `FellowshipCore` rank and membership under its configured hook. Exercise tracked and untracked membership states. |
| `FellowshipCore` | Yes | Audit proof and rank updates against the Fellowship collective and the configured relay clock, including removal and evidence cleanup. |
| `FellowshipReferenda` | Yes | Ongoing alarms matched their Scheduler tasks at the finalized pin. Audit deposits by state and recorded payer. [Alarm check](../checks/collectives/referenda-alarms.ts) |
| `FellowshipSalary` | Yes | Qualify the registration snapshot and claim liability through rank changes, independent of the Ambassador and Secretary instances. |
| `FellowshipTreasury` | Yes | Verify its converter and paymaster wiring independently of Ambassador Treasury. Replay accepted, failed and completed payouts. |
| `SecretaryCollective` | Yes | Trace the membership and rank adapter used by `SecretarySalary` and capture registration while ranks change. |
| `SecretarySalary` | Yes | Reconcile the Secretary instance's registration and unpaid claims against its own rank adapter, cycle and funding path. |

## People storage-bearing pallets

| Pallet | Existing data read | Next coverage to qualify |
| --- | --- | --- |
| `ChunksManager` | Yes | Confirm page number and hash ownership through upload, replacement and removal. Join a commitment to its caller's storage registration only if its source namespace is provable. |
| `Coinage` | Yes | Resolve each qualifying asset instance and pot contribution to the configured asset or member collection. Exercise creation, unload and destruction before proving supply or balance bounds. |
| `DummyDim` | — | Trace the runtime's configured use of reserved identifiers and its `People` map. Qualify disjointness and ownership at the exact allocation boundary. |
| `Identity` | Yes | Attribute deposit-backed usernames only with evidence of the original payer through authority replacement. [Identity checks](../checks/people/identity.ts) |
| `Members` | — | Reconcile identifier and ring membership with collections, generation and pending suspension or deletion. Resolve notifier inputs once stable members and queued changes can be distinguished. |
| `MembersNotifier` | — | Join subscriptions and pending or sealed pages with the matching local `Members` collection and batch sequence. Replay batching, reinitialization and retention without requiring simultaneous delivery to a remote chain. |
| `People` | Yes | Check reciprocal account, alias and personal ID relations by lifecycle. Resolve `Members` collection and identifier ownership with exact type conversions. |
| `PeopleLite` | — | Reconcile its own alias index and key or member ownership with the configured collection. Include expiry or upgrade to People only where the runtime implements it. |
| `RelayRandomness` | — | Trace the local relay proof to the stored sample used by consumers. Replay fresh and reused relay parents; only raise a state finding if provenance survives in local storage. |
| `Resources` | — | Reconcile bidirectional notification and allowance indexes by account and alias. Resolve username reservations to the configured owner and expiry queue, with cleanup and consumption fixtures. |

## Coretime storage-bearing pallets

| Pallet | Existing data read | Next coverage to qualify |
| --- | --- | --- |
| `Broker` | Yes | The native pot check covers recorded payouts. Audit workplan, workload and renewal across a sale boundary. [Broker checks](../checks/coretime/broker.ts) |

## Pallets without declared storage

These 26 runtime instances have no storage entries in the checked-in metadata. Give them a replay or configuration assertion through their actual runtime wiring. If source review exposes raw storage or state through another pallet, list that state and its lifecycle with the appropriate watch or diagnostic.

| Pallet | Present on | Coverage to qualify |
| --- | --- | --- |
| `AmbassadorOrigins` | Collectives | Assert Ambassador-specific tracks and origin routing through the configured governance calls. |
| `AssetTxPayment` | Asset Hub, People | Replay alternate fee payment and refund against the configured asset ledger and fee adapter. |
| `Coretime` | Relay | Replay the calls and permissions linking Relay core assignments to `ParaScheduler` and `OnDemand`. Include rejected origins and delayed scheduling. |
| `CumulusXcm` | All parachains | Replay origin conversion and the effects of representative messages on local `PolkadotXcm` and queues through each runtime's executor. |
| `FellowshipOrigins` | Collectives | Assert Fellowship-specific track and origin wiring independently of Ambassador and any privileged maintenance origins. |
| `MultiBlockElectionUnsigned` | Asset Hub | Exercise the allowed phase, submission and verifier state transitions through `MultiBlockElectionVerifier`. |
| `Origins` | Asset Hub, Relay | Assert deployed custom origin wiring to tracks and authorized calls, with instance-specific acceptance and rejection cases. |
| `ParachainsOrigin` | Relay | Assert origin conversion to the correct para identity and effects on the configured registration, scheduler or messaging consumer. |
| `PgasAllowance` | Asset Hub | Replay authorized gas-allowance transitions against the configured consumer and fee accounting, including denial and exhaustion. |
| `Utility` | All five | Replay dispatch batching and rollback behavior with representative stateful calls from each runtime. Verify origin propagation and partial versus atomic execution. |
| `VerifySignature` | Asset Hub, People | Replay the configured authorization path with a valid signature and a rejected origin or invalid signature. Confirm the downstream mutation follows the authorized call only. |
| `VestingPrecompiles` | Asset Hub | Replay the configured precompile and compare its vesting and balance effects with the native Vesting path at the same block. |
| `WeightReclaim` | All parachains | Verify reclaim accounting in the configured transaction extension path with successful and failing dispatches and the resulting block weight and fee handling. |

## Refresh the inventory

After a metadata refresh, list the pallet names, indices and storage entries from the checked-in metadata. Compare them with the previous inventory and the candidate finalized runtime for each genesis.

```sh
bun - <<'TS'
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings"

const config = await Bun.file(".papi/polkadot-api.json").json()
for (const [runtime, { metadata }] of Object.entries(config.entries)) {
  const bytes = new Uint8Array(await Bun.file(metadata).arrayBuffer())
  const { pallets } = unifyMetadata(decAnyMetadata(bytes))
  for (const { name, index, storage } of pallets) {
    const fields = storage?.items.map(({ name }) => name).join(", ")
    console.log(runtime, index, name, fields || "no storage entries")
  }
}
TS
```

Compare additions, removals, renames and layout changes with the runtime declarations and adapters. Follow custom keys and child tries through their owners. For the read column, resolve the [registered checks](../checks/index.ts) against the matching [reference runtime](../tests/runtime/polkadot-fixture.ts) and match each declaration's data keys and prefixes to the pallet storage entries. Recheck behavior even when the layout is unchanged. Keep installed runtime hashes and evidence for each pin separate from the checked-in fixture counts. [Descriptor workflow](writing-invariants.md#generate-descriptors) · [Watch policy](architecture.md#chain-access-and-watched-state)
