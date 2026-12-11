# Invariant check implementation plan

Implement state invariants for the Polkadot relay, Asset Hub, Coretime, People and Collectives. The inventory covered 233 pallet instances. Of those, 147 advance to invariant design, 55 are inputs to other checks, and 31 are excluded from recurring checks.

## Pallets to review

Apply each row to every runtime it names. Keep separate profiles for repeated instances with different configuration.

| Runtime scope | Pallets |
| --- | --- |
| All five | Balances, MessageQueue, Multisig, Proxy, Session, System |
| All four parachains | Aura, CollatorSelection, ParachainSystem, PolkadotXcm, XcmpQueue |
| Relay, Coretime, People, Collectives | AccumulateForward |
| Relay, Asset Hub, People | MultiBlockMigrations |
| Relay, Asset Hub | Whitelist |
| Asset Hub, People | AssetConversion, Assets, AssetsHolder, PoolAssets |
| Asset Hub, Collectives | Preimage, Scheduler |
| Relay | AuthorityDiscovery, Babe, Beefy, BeefyMmrLeaf, Configuration, Dmp, Grandpa, Historical, Hrmp, Mmr, Offences, OnDemand, ParaInclusion, Paras, ParaScheduler, ParasDisputes, ParaSessionInfo, ParasShared, ParasSlashing, Preimage, Registrar, StakingAhClient, XcmPallet |
| Asset Hub | AliasAccounts, AssetsFreezer, AssetsPrecompiles, Bounties, ChildBounties, Claims, ConvictionVoting, Dap, DelegatedStaking, DotnsGateway, ForeignAssets, Indices, MembersSubscriber, MultiAssetBounties, MultiBlockElection, MultiBlockElectionSigned, MultiBlockElectionVerifier, Nfts, NominationPools, Pgas, Psm, Referenda, Revive, Staking, StakingRcClient, ToKusamaXcmRouter, Treasury, Uniques, Vesting, VoterList |
| Coretime | Broker |
| People | ChunksManager, Coinage, Identity, Members, MembersNotifier, People, PeopleLite, Resources |
| Collectives | Alliance, AllianceMotion, AmbassadorCollective, AmbassadorCore, AmbassadorReferenda, AmbassadorSalary, AmbassadorTreasury, FellowshipCollective, FellowshipCore, FellowshipReferenda, FellowshipSalary, FellowshipTreasury, SecretaryCollective, SecretarySalary |

## Dependencies only

| Runtime scope | Pallets |
| --- | --- |
| All five | Authorship, Timestamp, TransactionPayment |
| All four parachains | AuraExt, CumulusXcm, ParachainInfo |
| Relay, Asset Hub, People, Collectives | Parameters |
| Relay, Asset Hub | Origins |
| Asset Hub, People, Collectives | AssetRate |
| Asset Hub, People | AssetTxPayment, NetworkSuffix, OriginRestriction |
| Relay | Coretime, Initializer, ParachainsOrigin, ParaInherent, Scheduler |
| Asset Hub | AssetsPrecompilesPermit, MultiBlockElectionUnsigned, PgasAllowance, SnowbridgeSystemFrontend, VestingPrecompiles |
| People | RelayRandomness |
| Collectives | AmbassadorOrigins, FellowshipOrigins |

## Exclusions

| Runtime scope | Pallets |
| --- | --- |
| All five | Utility |
| All four parachains | WeightReclaim |
| Asset Hub, People | VerifySignature |
| Relay | AssetRate, Auctions, Bounties, ChildBounties, Claims, ConvictionVoting, Crowdloan, DelegatedStaking, FastUnstake, Indices, NominationPools, RcMigrator, Referenda, Slots, Staking, Treasury, Vesting, VoterList |
| Asset Hub | AhOps |
| People | DummyDim |

Review any remaining relay lease or crowdloan obligations as finite cleanup work. Keep Asset Hub Claims and Uniques in scope while they hold live records. Review MultiBlockMigrations as the shared upgrade mechanism.

## Implementation order

The catalog below defines 178 work items. Keep the existing module and check IDs for checks that already have callers.

1. **Verify existing checks and prepare runtime profiles.** Use the Relay and Asset Hub descriptors already in the repository. Generate descriptors for Coretime, People and Collectives before enabling their checks. Match genesis, installed runtime and required layouts, and reuse the FRAME migration controls where the runtime exposes them. For each check, verify the configured semantics even when its layout matches another chain. [Descriptor workflow](writing-invariants.md#generate-descriptors)
2. **Implement exact reads and value-only aggregates.** Start with account references, balances, migration status and authority lists. Then add bounded reads, row-local predicates and whole-map counts. Reuse the typed storage factory and its existing incremental sums and counts.
3. **Implement key-aware checks and joins.** Start with Asset Hub asset counts, deposits and holds, then cover staking, governance, relay registration, Coretime regions and People indices. Use the existing reactive map API for key-aware evaluation. Share decoded maps and per-key group totals between checks on the same chain.
4. **Implement traversals and hashes.** Cover queue and bag links, BEEFY and MMR commitments, election snapshots and Revive code. Cache hashes per changed row or aggregate input. Start with a pinned full calculation, then measure bootstrap and best-head costs before enabling continuous evaluation.

### Existing checks

| Module | Remaining work |
| --- | --- |
| [Native issuance](../checks/total-issuance/index.ts) | Confirm the strict 1,000 DOT threshold, reviewed account-store semantics and migration handling on Relay and Asset Hub. The module currently lists all five genesis hashes. Verify the native accounting profile independently on Coretime, People and Collectives before treating the shared module as supported there. |
| [Account consumer references](../checks/account-consumer-references.ts) | Verify the existing Relay and Asset Hub profiles, then verify the other three runtimes before expanding coverage. The provider-or-sufficient reference check is separate. |
| [Disabled validators](../checks/disabled-validators.ts) | Reuse the existing strict ordering and bounds check. Verify the session layout and activation rules on each additional runtime before extending its scope. |
| [Migration health](../checks/migration-health.ts) | Reuse the Asset Hub stuck result. Verify the cursor and upgrade controls for Relay and People before enabling these profiles. |
| [Asset sufficient accounts](../checks/asset-sufficient-accounts.ts) | Keep the existing bound on recorded counters and add the distinct per-asset comparison with actual Sufficient account rows. Share the account aggregation with the total-account check. |

### Storage and acceptance

- Bind watches before evaluating. Use an exact key for a named value or fixed map key, and the instance prefix for maps with dynamic keys. For a map join, declare every participating prefix or fixed key up front. Resolve pallet aliases, storage hashers, metadata defaults and runtime constants in the profile. Compare decoded AccountId32 bytes for ordering.
- The catalog's work column describes the implementation. **Read** uses exact keys and a synchronous comparison. **Count** counts failing value-only rows. **Reduce** compares counts, totals or extrema using an incremental aggregate. **Keyed** checks a row and its decoded key. **Join** resolves associated rows or compares sets. **Group** maintains per-key totals, counts or bounds. **Graph** checks bounded traversal or derived node positions. **Hash** caches verification by input version. **Verify** exercises an existing check. **Extend** builds on one.
- Evaluate inputs at one block hash. Use per-profile initialization, upgrade and migration gates. A valid empty map, absent optional row and metadata default can have different meanings. Report unsupported layouts, deferred migrations and execution errors through the existing outcomes. For a cross-pallet predicate that depends on another chain's receipt, use the local on-chain status only where it proves the stated relationship.
- For every new check, compare the monitor result with an independent full calculation on a pinned fixture. Exercise a valid snapshot, a violation and the applicable insert, update, delete, missing/default and phase-boundary cases. For shared operators, exercise checkpoint recovery and a replacement best head. Verify the intended node's RPC coverage and measure bootstrap cost, memory and update fan-out before enabling alerts. Run `bun run check` and `bun run test`. Run Chopsticks fixtures under Node.js and keep the monitor on Bun. [Writing invariants](writing-invariants.md) · [V1 verification](v1-implementation-plan.md#verification-and-performance-acceptance)
- Register shared modules once under sharedInvariants with the reviewed genesis hashes. Register single-chain modules under monitor.invariants. Roll out with notification rules and bounded diagnostics. Keep large checks in pinned verification until their live cost is measured.

The runtime scopes below apply to the planned checks. Pallets in the inventory without a corresponding predicate remain discovery work.

## Check catalog

Storage names without a pallet prefix refer to the instance named in the heading. Constants, reason types and runtime configuration are profile inputs. Use one scoped check per predicate or a shared computation with separate outcomes where the listed predicates rely on the same storage.

[Accounts, assets and Coretime](#accounts-assets-and-coretime) · [Consensus, staking and relay state](#consensus-staking-and-relay-state) · [Governance, identity and collectives](#governance-identity-and-collectives) · [Messaging and migrations](#messaging-and-migrations)

### Accounts, assets and Coretime

#### frame-system

All five. System.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `System.Account` | A persistent System.Account entry has at least one provider or sufficient reference. |
| Verify | `System.Account` | Every System.Account with a nonzero consumer count has at least one provider. |

#### pallet-balances

All five, with issuance scoped in its row. Balances.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Verify | `Balances.TotalIssuance`, `System.Account` | On the reviewed Polkadot relay and Asset Hub profiles, when native accounting is stable, abs(Balances.TotalIssuance - sum(System.Account.data.free + System.Account.data.reserved)) is strictly below 1,000 DOT. |
| Join | `Balances.Holds`, `System.Account` | For each owner in Balances.Holds, sum its hold amounts. The sum must be no greater than System.Account.data.reserved for the owner. A missing System.Account contributes zero. |
| Join | `Balances.Locks`, `Balances.Freezes`, `System.Account` | For each owner in Balances.Locks or Balances.Freezes, the largest stored lock or freeze amount is at most System.Account.data.frozen for that owner. A missing System.Account contributes zero. |
| Count | `Balances.Holds`, `Balances.Freezes` | Within each Balances.Holds or Balances.Freezes record, no two entries have the same reason variant. |

#### pallet-assets

Asset Hub and People. Assets and PoolAssets on both, plus ForeignAssets on Asset Hub.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `Asset`, `Account`, configured AssetsHolder.BalancesOnHold | For every Asset outside Destroying status, its supply is at least the sum of its Account balances and the holds of its configured holder. Group by asset ID and use the instance profile to include a holder only where configured. |
| Group | `Asset`, `Account` | For each non-Destroying Asset entry on the reviewed Polkadot profiles, Asset.accounts equals the count of Account keys for that asset in the same pallet instance. |
| Extend | `Asset`, `Account` | For each non-Destroying Asset entry, Asset.sufficients equals the count of Account rows whose reason is Sufficient in the same pallet instance. Group only accounts whose reason is Sufficient. Reuse the decoded account index from the total-account comparison. |
| Group | `Asset`, `Approvals` | For each non-Destroying Asset entry, Asset.approvals equals the count of Approvals keys for the asset in the same pallet instance. |
| Join | `Asset`, `Account`, `Approvals`, `Metadata`, `Reserves` | Every Account, Approvals, Metadata and Reserves record references an existing Asset entry. Extract the leading asset ID from every child row. |

#### pallet-assets-holder

Asset Hub and People. AssetsHolder.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `AssetsHolder.BalancesOnHold`, `AssetsHolder.Holds` | For each asset and account in either map, BalancesOnHold equals the sum of Holds.amount. If that sum is zero, BalancesOnHold must be absent. |
| Count | `AssetsHolder.Holds` | Every stored Holds amount is nonzero. |
| Count | `AssetsHolder.Holds` | A Holds entry contains no duplicate hold reason for an asset and account. |

#### pallet-assets-freezer

Asset Hub. AssetsFreezer.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `AssetsFreezer.FrozenBalances`, `AssetsFreezer.Freezes` | For each asset and account in either map, FrozenBalances equals the optional maximum amount in Freezes. An absent or empty Freezes list requires FrozenBalances to be absent. |
| Count | `AssetsFreezer.Freezes` | A Freezes entry contains no duplicate freeze reason for an asset and account. |

#### pallet-assets-precompiles

Asset Hub. AssetsPrecompiles.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `AssetsPrecompiles.AssetIndexToForeignAssetId`, `AssetsPrecompiles.ForeignAssetIdToAssetIndex` | AssetIndexToForeignAssetId and ForeignAssetIdToAssetIndex are inverse mappings. |
| Join | `AssetsPrecompiles.AssetIndexToForeignAssetId`, `AssetsPrecompiles.NextAssetIndex` | Every key in AssetIndexToForeignAssetId is strictly below NextAssetIndex. If NextAssetIndex is absent, use its zero default. Maintain the highest stored index. Apply the metadata default if the next-index key is absent. |

#### pallet-asset-conversion

Asset Hub and People. AssetConversion.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Keyed | `AssetConversion.Pools` | Every stored Pools key identifies two distinct assets. |
| Group | `AssetConversion.Pools` | No two Pools entries reference the same LP asset ID. Group by decoded LP asset ID and flag a count above one. |
| Join | `AssetConversion.Pools`, `AssetConversion.NextPoolAssetId` | When Pools is nonempty, NextPoolAssetId is set and each Pools.lp_token is strictly below it. A missing next ID is valid when there are no pools. Avoid invalidating every pool for a counter update by maintaining the maximum allocated ID. |
| Join | `AssetConversion.PoolFees`, `AssetConversion.Pools` | Every PoolFees entry refers to an existing Pools entry. |

#### pallet-psm

Asset Hub. Psm.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Psm.ExternalAssets`, `Psm.Psm`, `Psm.PsmDebt`, `Assets.Account`, `ForeignAssets.Account`, reserve account and Fungibles configuration | For each (internal, external) in Psm.ExternalAssets, the external-asset balance of the derived PSM reserve account covers floor(PsmDebt[internal, external] * 10^(external.decimals - Psm[internal].internal_decimals)). Use stored decimals and the runtime's configured Fungibles adapter. Use checked bigint scaling for the decimal conversion. Mirror the configured native-trust-backed and foreign asset routes and reject unreviewed asset routes. |
| Join | `Psm.PsmDebt`, `Psm.Psm`, `Psm.ExternalAssets` | Every PsmDebt entry identifies a configured Psm and an asset in that PSM’s ExternalAssets. |
| Group | `Psm.Psm`, `Psm.ExternalAssets` | Each Psm record’s external_count equals the number of ExternalAssets records in that instance. |

#### pallet-accumulate-and-forward

Relay, Coretime, People and Collectives. AccumulateForward.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `AccumulateForward.LastForwardBlock`, relay System.Number or parachain ParachainSystem.ValidationData and ParachainSystem.LastRelayChainBlockNumber | When LastForwardBlock exists, it is at most System.Number on the relay and at most ParachainSystem.ValidationData.relay_parent_number on Coretime, People and Collectives. On a parachain without ValidationData, use LastRelayChainBlockNumber. Choose the clock in the chain profile before decoding. An absent forwarding marker means no attempt has been recorded. |

#### pallet-broker

Coretime. Broker.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `Broker.Reservations`, `MaxReservedCores` | Reservations does not exceed MaxReservedCores. |
| Read | `Broker.AutoRenewals`, `MaxAutoRenewals` | AutoRenewals is sorted by the deployed renewal key and its length does not exceed MaxAutoRenewals. Use the stored core comparator from the deployed Broker implementation. |
| Read | `Broker.SaleInfo` | The number of cores sold in SaleInfo does not exceed the number offered. |
| Keyed | `Broker.Regions` | Every Regions entry has an end timeslice greater than the begin timeslice in its key. |
| Keyed | `Broker.Regions` | Each Regions key has a nonempty core mask. Reject an all-zero decoded mask. |

#### pallet-indices

Asset Hub. Indices.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `Indices.Accounts` | Every permanent Accounts index has a recorded deposit of zero. |

#### pallet-nfts

Asset Hub. Nfts.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `Nfts.Collection`, `Nfts.Item` | For each Collection, its item counter equals the number of Item records in that collection. |
| Join | `Nfts.Account`, `Nfts.Item` | Nfts.Account entries match Item ownership in both directions. |
| Join | `Nfts.CollectionAccount`, `Nfts.Collection` | Nfts.CollectionAccount entries match Collection ownership in both directions. |
| Join | `Nfts.Item`, `Nfts.CollectionMetadataOf`, `Nfts.CollectionConfigOf`, `Nfts.Collection` | Every Nfts Item, CollectionMetadataOf or CollectionConfigOf record references a stored Collection. |

#### pallet-uniques

Asset Hub. Uniques.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `Uniques.Class`, `Uniques.Asset` | For each Class, its item count equals the number of Asset entries belonging to that class. |
| Join | `Uniques.Account`, `Uniques.Asset` | Uniques.Account and Asset agree on item ownership in both directions. |
| Join | `Uniques.ClassAccount`, `Uniques.Class` | Uniques.ClassAccount and Class agree on class ownership in both directions. |
| Join | `Uniques.Asset`, `Uniques.Class` | Each Uniques.Asset entry references a stored Class. |

#### pallet-vesting

Asset Hub. Vesting.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `Vesting.Vesting`, configured schedule limit | Each Vesting entry contains at most the configured maximum number of schedules. |
| Count | `Vesting.Vesting` | Each persisted Vesting schedule has a nonzero locked amount and release rate. |
| Join | `Vesting.Vesting`, `Balances.Locks`, `ParachainSystem.ValidationData`, `ParachainSystem.LastRelayChainBlockNumber` | For the native vesting profile, the Balances.Locks entry with ID vesting followed by one ASCII space covers the sum of remaining locked amounts in Vesting.Vesting at the relay height stored in ParachainSystem.ValidationData.relay_parent_number, or LastRelayChainBlockNumber when validation data is absent. Compute remaining amounts with saturating block and amount arithmetic. A stale lock may be larger. Recompute schedule requirements with the on-chain relay clock. Measure fan-out on clock changes before enabling live. |

#### pallet-proxy

All five. Proxy.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `Proxy.Proxies`, runtime ProxyType ordinal order | Each Proxies list is strictly ordered by (delegate raw AccountId32 bytes, ProxyType declaration order, delay). |
| Keyed | `Proxy.Proxies` | No Proxies definition delegates to its own owner account. |
| Group | `Proxy.Proxies`, `Proxy.Announcements`, `System.Account` | For a configured native-currency proxy pallet, an account’s reserved balance covers its recorded Proxies and Announcements deposits. Other reserve sources can contribute to the reserved balance. |

#### pallet-multisig

All five. Multisig.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `Multisig.Multisigs` | Each stored Multisigs approval list is strictly ordered by raw AccountId32 bytes. |
| Count | `Multisig.Multisigs` | Each Multisigs record includes its stored depositor in the approvals list. |
| Group | `Multisig.Multisigs`, `System.Account` | For each depositor, the sum of their stored Multisigs deposits is covered by the depositor’s reserved native balance. |

#### pallet-revive

Asset Hub. Revive.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Revive.PristineCode`, `Revive.CodeInfoOf` | Each PristineCode hash has a CodeInfoOf record and vice versa. |
| Group | `Revive.CodeInfoOf`, `Revive.AccountInfoOf` | For each nonzero code hash, CodeInfoOf.refcount equals the count of AccountInfoOf.Contract code references plus AccountInfoOf.DelegatedEOA snapshot code references under the v2.7.0 Revive profile. Reject a nonzero reference with no CodeInfoOf entry. Project contract and delegated EOA snapshot references by hash. Ignore the zero hash and check both the counted references and the stored metadata. |
| Hash | `Revive.PristineCode` | For each PristineCode entry, Keccak-256 of the stored bytecode equals the key. Hash the decoded byte vector without its SCALE length prefix. Cache Keccak-256 per changed bytecode row. Measure bootstrap cost separately from per-block updates. |
| Hash | `Revive.OriginalAccount` | Each Revive.OriginalAccount key equals the final 20 bytes of Keccak-256 of its stored AccountId32, or the first 20 bytes for an Ethereum-derived AccountId32 with twelve trailing 0xee bytes. |

#### asset-hub-polkadot-runtime

Asset Hub. Cross-pallet asset accounting.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `AssetConversion.Pools`, `PoolAssets.Asset` | Each AssetConversion.Pools record resolves to an existing PoolAssets.Asset entry for its configured LP asset ID. |
| Join | `AssetsHolder.BalancesOnHold`, `Assets.Account` | For every nonzero AssetsHolder.BalancesOnHold entry, Assets.Account exists for the same asset ID and AccountId. Use the trust-backed Assets instance wired to AssetsHolder. |

### Consensus, staking and relay state

#### pallet-session

All five. Session.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Verify | `Session.DisabledValidators`, `Session.Validators` | Session.DisabledValidators indices are strictly increasing and each is below the length of Session.Validators. |
| Join | `Session.NextKeys`, `Session.KeyOwner`, runtime session key types | For every (validator, session keys) entry in Session.NextKeys, decode the runtime's session key bundle. For each key type, Session.KeyOwner[(key type, raw key bytes)] equals that validator. Conversely, every KeyOwner row is present in the corresponding NextKeys bundle. Flatten each session bundle into typed key references. Compare type ID and raw bytes, not the display encoding. |
| Read | `Session.QueuedKeys` | QueuedKeys contains at most one tuple per queued validator ID. |

#### pallet-aura

All four parachains. Aura.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `Aura.Authorities` | Aura.Authorities is nonempty after chain initialization. |
| Read | `Aura.CurrentSlot`, `Timestamp.Now`, Aura slot-duration configuration | After timestamp initialization, Aura.CurrentSlot equals floor(Timestamp.Now in milliseconds divided by the runtime's Aura slot duration in milliseconds). Use the duration of the runtime at the selected block. |

#### pallet-collator-selection

All four parachains. CollatorSelection.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `CollatorSelection.CandidateList` | The deposits in CandidateList are in nondecreasing order. Equal deposits are allowed. |
| Read | `CollatorSelection.Invulnerables` | CollatorSelection.Invulnerables is in nondecreasing order of raw AccountId32 bytes. |
| Read | `CollatorSelection.CandidateList` | CandidateList contains no duplicate candidate account. |
| Join | `CollatorSelection.CandidateList`, `System.Account` | For native-reserve collator selection, each CandidateList deposit is covered by the corresponding account’s reserved native balance. |

#### pallet-authority-discovery

Relay. AuthorityDiscovery.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `AuthorityDiscovery.Keys`, `AuthorityDiscovery.NextKeys` | Neither Keys nor NextKeys contains duplicate authority IDs. |

#### pallet-babe

Relay. Babe.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `Babe.EpochConfig` | EpochConfig exists after BABE genesis initialization. |
| Read | `Babe.CurrentSlot`, `Babe.GenesisSlot` | After initialization, Babe.CurrentSlot is at or after GenesisSlot. |
| Read | `Babe.SkippedEpochs` | SkippedEpochs is strictly sorted by epoch index, and each entry's epoch index is at least its session index. |

#### pallet-grandpa

Relay. Grandpa.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Grandpa.CurrentSetId`, `Grandpa.SetIdSession` | After initialization, SetIdSession contains CurrentSetId and has no key greater than CurrentSetId. |
| Read | `Grandpa.Authorities` | Authorities contains no duplicate authority ID. |

#### pallet-beefy

Relay. Beefy.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Beefy.ValidatorSetId`, `Beefy.SetIdSession` | Once initialized, ValidatorSetId has a SetIdSession entry and no SetIdSession key exceeds ValidatorSetId. |
| Read | `Beefy.Authorities`, `Beefy.NextAuthorities` | Neither Authorities nor NextAuthorities contains a duplicate BEEFY key. |

#### pallet-beefy-mmr

Relay. BeefyMmrLeaf.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `BeefyMmrLeaf.BeefyNextAuthorities`, `BeefyMmrLeaf.BeefyAuthorities` | After BEEFY initialization, BeefyNextAuthorities.id equals BeefyAuthorities.id + 1, and both stored set lengths are positive. |

#### pallet-offences

Relay. Offences.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Offences.ConcurrentReportsIndex`, `Offences.Reports` | Every report ID in ConcurrentReportsIndex resolves to a Reports row. |

#### pallet-staking-async-ah-client

Relay. StakingAhClient.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `StakingAhClient.ValidatorSet` | When StakingAhClient.ValidatorSet contains a complete buffered validator report, its validator IDs are strictly ordered by raw AccountId32 bytes. |
| Group | `StakingAhClient.OffenceSendQueueOffences`, `StakingAhClient.OffenceSendQueueCursor` | When OffenceSendQueueOffences is nonempty, its page keys are contiguous from zero through OffenceSendQueueCursor inclusive. When empty, OffenceSendQueueCursor is zero. Track page count and bounds without constructing a synthetic range. |

#### pallet-staking-async-rc-client

Asset Hub. StakingRcClient.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `StakingRcClient.IncompleteSessionReport` | IncompleteSessionReport, when set, records a report with the leftover flag. |

#### pallet-staking-async

Asset Hub. Staking.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `Staking.Ledger` | For each Ledger, total equals active stake plus the sum of unlocking chunk values. |
| Join | `Staking.Bonded`, `Staking.Ledger`, `Staking.Payee` | In stable Asset Hub staking state, each Staking.Bonded[stash] value identifies a Ledger row whose stash equals the key and whose stash has a Payee row. Each Ledger and Payee row must be referenced by the corresponding bonded stash. |
| Join | `Staking.Bonded`, `Staking.Ledger`, `Staking.VirtualStakers`, `Balances.Holds`, staking hold reason | For a bonded stash outside VirtualStakers, its staking hold equals the corresponding Ledger.total. |
| Reduce | `Staking.Validators`, `Staking.Nominators`, `Staking.VirtualStakers`, `Staking.CounterForValidators`, `Staking.CounterForNominators`, `Staking.CounterForVirtualStakers` | CounterForValidators, CounterForNominators and CounterForVirtualStakers each equal the size of the corresponding map. |
| Read | `Staking.ActiveEra`, `Staking.CurrentEra` | When both are present, the ActiveEra index does not exceed CurrentEra. |

#### pallet-delegated-staking

Asset Hub. DelegatedStaking.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `DelegatedStaking.Agents`, `DelegatedStaking.Delegators` | For each agent, total_delegated equals the sum of Delegators amounts that reference that agent. |
| Join | `DelegatedStaking.Agents`, `DelegatedStaking.Delegators` | No account has both an Agents and a Delegators entry. |
| Count | `DelegatedStaking.Agents` | In each Agents entry, pending_slash does not exceed total_delegated. |
| Count | `DelegatedStaking.Agents` | In each Agents entry, unclaimed_withdrawals do not exceed total_delegated. |
| Join | `DelegatedStaking.Delegators`, `DelegatedStaking.Agents` | Every Delegators entry points to an existing Agents entry and records a nonzero delegation. |

#### pallet-nomination-pools

Asset Hub. NominationPools.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `NominationPools.TotalValueLocked`, `NominationPools.BondedPools`, `Staking.Bonded`, `Staking.Ledger` | TotalValueLocked equals the sum of active and unbonding stake of bonded pool accounts through the configured staking adapter. Derive bonded accounts with the configured pallet ID and apply the pinned staking adapter to active plus unlocking stake. |
| Group | `NominationPools.BondedPools`, `NominationPools.PoolMembers` | For each BondedPools record, its member counter equals the number of PoolMembers referencing that pool. |
| Join | `NominationPools.ReversePoolIdLookup`, `NominationPools.BondedPools`, pool account derivation | ReversePoolIdLookup agrees with the derived bonded accounts for stored BondedPools. |
| Join | `NominationPools.PoolMembers`, `NominationPools.BondedPools` | Every PoolMembers record points to an existing BondedPools record. |

#### pallet-bags-list

Asset Hub. VoterList.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Keyed | `VoterList.ListNodes`, bag thresholds | A ListNodes entry has the bag upper bound determined by its stored score and the configured thresholds. Use the node's recorded score and the configured lower-bound lookup. |
| Graph | `VoterList.ListBags`, `VoterList.ListNodes` | Each ListBags head and tail and each ListNodes prev and next link agrees with the other end of the link. Compare each edge with its inverse and check endpoint links. |
| Graph | `VoterList.CounterForListNodes`, `VoterList.ListNodes`, `VoterList.ListBags` | CounterForListNodes equals the map's record count, and each stored node is reachable exactly once from a bag head. Walk once per bag with a shared visited set to detect cycles, duplicates and unreachable rows. |

#### pallet-election-provider-multi-block

Asset Hub. MultiBlockElection and MultiBlockElectionSigned.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Hash | `MultiBlockElection.PagedVoterSnapshot`, `MultiBlockElection.PagedVoterSnapshotHash`, `MultiBlockElection.PagedTargetSnapshot`, `MultiBlockElection.PagedTargetSnapshotHash`, `MultiBlockElection.CurrentPhase`, `MultiBlockElection.Round` | For each (round, page) in PagedVoterSnapshot or PagedTargetSnapshot, verify the Blake2-256 hash of the SCALE-encoded page value against its corresponding PagedVoterSnapshotHash or PagedTargetSnapshotHash row. Cache each page digest. Identify the active snapshot round and handle legitimate page creation and cleanup in the phase selector. |
| Join | `MultiBlockElectionSigned.SortedScores`, `MultiBlockElectionSigned.SubmissionMetadataStorage`, `MultiBlockElection.CurrentPhase`, `MultiBlockElection.Round` | For each (account, score) in MultiBlockElectionSigned.SortedScores[round] during the signed phase, SubmissionMetadataStorage[round, account] exists and its claimed_score equals score. |

#### pallet-dap

Asset Hub. Dap.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `Dap.BudgetAllocation` | A configured BudgetAllocation sums to 100 percent using the stored Perbill parts. |
| Read | `Dap.BudgetAllocation`, configured budget recipient keys | Every BudgetAllocation key is a registered recipient under the deployed configuration. |
| Read | `Dap.LastIssuanceTimestamp`, `Timestamp.Now` | Dap.LastIssuanceTimestamp is at most Timestamp.Now. Asset Hub wires Dap's time provider to pallet-timestamp, so both values are in milliseconds. |

#### polkadot-runtime-common

Relay. Registrar deposit accounting.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `Registrar.Paras`, `System.Account` | Group Registrar.Paras deposits by manager. For each manager, their sum must be at most System.Account.data.reserved. Use the relay registrar's Balances adapter and treat a missing account as zero. |

#### polkadot-runtime-parachains

Relay. Paras, ParasShared, Dmp and Hrmp.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Paras.Parachains`, `Paras.ParaLifecycles`, `Paras.Heads`, `Paras.CurrentCodeHash` | Every live parachain in Paras.Parachains has a registered lifecycle, an active head and a current validation code hash. |
| Join | `Paras.CurrentCodeHash`, `Paras.PastCodeHash`, `Paras.FutureCodeHash`, `Paras.CodeByHash` | Every retained current, past or future validation-code hash that the deployed runtime still references resolves to CodeByHash. Join retained references to stored code using the deployed lifecycle. Prefer a key-presence projection so unchanged Wasm blobs are not repeatedly decoded. |
| Join | `Paras.PvfActiveVoteList`, `Paras.PvfActiveVoteMap` | PvfActiveVoteList agrees with the keys in PvfActiveVoteMap. |
| Read | `ParasShared.CurrentSessionIndex`, `ParasShared.ActiveValidatorIndices`, `Session.CurrentIndex`, `Session.Validators` | When ParasShared.CurrentSessionIndex equals Session.CurrentIndex, ParasShared.ActiveValidatorIndices is duplicate-free and every index is below the length of Session.Validators. Use the full session set for these indices. |
| Group | `Dmp.DownwardMessageQueueMeta`, `Dmp.DownwardMessageQueuePages` | For each para, Dmp.DownwardMessageQueueMeta has first_full <= first_free, and the active indices in that range resolve to DownwardMessageQueuePages. Ignore pages awaiting lazy deletion. Compare active page counts and bounds without allocating the entire range. Ignore pages below first_full pending cleanup. |
| Join | `Hrmp.HrmpChannels`, `Hrmp.HrmpIngressChannelsIndex`, `Hrmp.HrmpEgressChannelsIndex` | Each HrmpChannels entry appears in the matching sender egress and recipient ingress indices, and each index entry resolves to a channel. |
| Join | `Hrmp.HrmpChannels`, `Hrmp.HrmpChannelContents` | For each HrmpChannels entry, msg_count equals the number of messages in HrmpChannelContents and total_size equals the sum of the lengths of their decoded data vectors. An absent contents row represents an empty queue. Cache the message count and sum of decoded payload sizes per channel. |
| Group | `Hrmp.HrmpOpenChannelRequestsList`, `Hrmp.HrmpOpenChannelRequests`, `Hrmp.HrmpOpenChannelRequestCount` | HrmpOpenChannelRequestsList and HrmpOpenChannelRequests agree on live requests, and the per-sender HrmpOpenChannelRequestCount matches those requests. |

#### polkadot-runtime

Relay. Registration, authority commitments and historical state.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Registrar.Paras`, `Paras.ParaLifecycles`, `Paras.Parachains` | For each Registrar.Paras ID whose Paras.ParaLifecycles value is Parachain, Paras.Parachains contains that ID. |
| Hash | `Beefy.Authorities`, `Beefy.NextAuthorities`, `BeefyMmrLeaf.BeefyAuthorities`, `BeefyMmrLeaf.BeefyNextAuthorities`, session activation controls | At the configured BEEFY activation phase, recomputing the key-set Merkle roots from Beefy.Authorities and Beefy.NextAuthorities yields the corresponding current and next BeefyMmrLeaf commitments. Use the deployed key conversion and Merkle algorithm. Hash the authority lists only when they change and compare sets in the matching activation phase. |
| Join | `Historical.HistoricalSessions`, `Historical.StoredRange` | Each Historical.HistoricalSessions key lies in the half-open interval in Historical.StoredRange. When StoredRange is absent, HistoricalSessions is empty. |
| Graph | `Mmr.Nodes`, `Mmr.NumberOfLeaves` | The key set of Mmr.Nodes equals the peak positions of the postorder MMR with Mmr.NumberOfLeaves leaves. The v2.7.0 pallet keeps only those peaks on-chain. Derive peak positions from leaf count with the deployed indexing convention. Compare key sets without reading off-chain MMR nodes. |

### Governance, identity and collectives

#### pallet-alliance

Collectives. Alliance.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `Alliance.Members` | An account appears in at most one Alliance.Members role list. Index accounts across all role keys. |
| Count | `Alliance.Members` | Each Alliance.Members role list is strictly ordered by raw AccountId32 bytes. |
| Group | `Alliance.DepositOf`, `Alliance.Members` | Every Alliance.DepositOf account is present in Alliance.Members under Fellow, Ally or Retiring. Maintain a membership index by raw account bytes. |
| Join | `Alliance.RetiringMembers`, `Alliance.Members[Retiring]` | RetiringMembers and the retiring role list in Members contain the same accounts. |

#### pallet-collective

Collectives. AllianceMotion.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `AllianceMotion.Proposals`, `AllianceMotion.ProposalOf`, `AllianceMotion.Voting` | Proposals contains each active proposal hash once, and its set of hashes equals the key sets of ProposalOf and Voting after block execution. |
| Count | `AllianceMotion.Voting` | For each Voting entry, the ayes and nays lists are individually unique and disjoint. |
| Read | `AllianceMotion.Members` | Members is in nondecreasing order of raw AccountId32 bytes. |
| Read | `AllianceMotion.Prime`, `AllianceMotion.Members` | If AllianceMotion.Prime is set, the same AccountId32 is present in AllianceMotion.Members. |

#### pallet-ranked-collective

Collectives. FellowshipCollective, AmbassadorCollective and SecretaryCollective.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `IdToIndex`, `IndexToId` | For each rank, IdToIndex and IndexToId are inverse mappings. |
| Group | `Members`, `MemberCount` | For each rank, MemberCount equals the number of Members whose rank is at least that rank. Aggregate by stored rank and derive cumulative counts. Compare missing rank counts with zero. |
| Group | `IndexToId`, `MemberCount` | For each rank, IndexToId contains exactly the index range from zero through MemberCount minus one. Per rank, check row count and the index bounds to prove contiguity. |
| Group | `Members`, `IdToIndex` | For each Members entry, IdToIndex contains that account at exactly the ranks from zero through its recorded rank. Group index ranks by account and compare coverage with the member's recorded rank. |

#### pallet-core-fellowship

Collectives. FellowshipCore and AmbassadorCore.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `MemberEvidence`, `Member` | In each of FellowshipCore and AmbassadorCore, every MemberEvidence key has a corresponding Member entry in the same instance. |
| Keyed | `Member`, `System.Number` | Every recorded Member last_proof and last_promotion block is at or before the current block. Update each member's candidate maximum on row changes, then compare the aggregate maximum to the block clock. |

#### pallet-salary

Collectives. FellowshipSalary, AmbassadorSalary and SecretarySalary.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Claimant`, `Status` | If a salary instance has Claimant rows, its Status exists and each Claimant.last_active is at most Status.cycle_index. Maintain the highest recorded claimant cycle and evaluate missing-status behaviour separately. |
| Read | `Status` | In a salary payout cycle, Status.total_unregistered_paid does not exceed Status.budget. |

#### pallet-referenda

Asset Hub and Collectives. Referenda on Asset Hub, FellowshipReferenda and AmbassadorReferenda on Collectives.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Reduce | `ReferendumCount`, `ReferendumInfoFor` | ReferendumCount equals the number of retained ReferendumInfoFor entries. |
| Join | `MetadataOf`, `ReferendumInfoFor` | Every MetadataOf key resolves to a ReferendumInfoFor entry. |
| Join | `TrackQueue`, `ReferendumInfoFor` | Each referendum index in TrackQueue is a key in ReferendumInfoFor. Completed referenda can remain in the queue until cleanup. |
| Count | `ReferendumInfoFor` | In an ongoing ReferendumInfoFor entry with both blocks recorded, deciding begins before the confirming deadline. |
| Count | `ReferendumInfoFor`, configured track IDs | An ongoing ReferendumInfoFor entry references a configured track for that pallet instance. Bind the track table per pallet instance and runtime profile. |

#### pallet-conviction-voting

Asset Hub. ConvictionVoting.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `ConvictionVoting.VotingFor` | For every VotingFor Casting entry, vote indices are strictly sorted and unique. |
| Keyed | `ConvictionVoting.VotingFor` | No VotingFor Delegating entry points back to its own account. |
| Count | `ConvictionVoting.ClassLocksFor` | Each ClassLocksFor list contains at most one entry per class ID. |

#### pallet-treasury

Asset Hub and Collectives. Treasury on Asset Hub, FellowshipTreasury and AmbassadorTreasury on Collectives.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Spends`, `SpendCount` | Every Spends index is below SpendCount. Track the maximum stored spend ID. |
| Count | `Spends` | Each Spends record has a validity start before expiry. |
| Join | `Approvals`, `Proposals` | Each legacy Approvals entry points to an existing Proposals row wherever legacy proposals are still enabled. Apply only where the checked instance supports legacy proposals. |

#### pallet-bounties

Asset Hub. Bounties.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Bounties.Bounties`, `Bounties.BountyDescriptions`, `Bounties.BountyApprovals`, `Bounties.BountyCount` | Each Bounties index is below BountyCount. Bounties and BountyDescriptions have the same keys, and each BountyApprovals index references a Bounties entry. Compare both map directions and resolve every approval ID. |
| Count | `Bounties.Bounties` | A Bounties entry with a recorded curator fee has a fee strictly less than its bounty value. |

#### pallet-child-bounties

Asset Hub. ChildBounties.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Count | `ChildBounties.ChildBounties` | A ChildBounties entry with a recorded curator fee has a fee strictly less than its child bounty value. |
| Group | `ChildBounties.ChildBounties`, `MaxActiveChildBountyCount` | The active ChildBounties of a parent do not exceed MaxActiveChildBountyCount. Count outstanding child rows by parent according to the deployed lifecycle. |
| Group | `ChildBounties.ParentChildBounties`, `ChildBounties.ChildBounties` | For each parent ID, ParentChildBounties equals the number of ChildBounties records with that parent ID in the key. Compare over parents on either side and use the counter's zero default. Share the per-parent count with the configured bound check. |

#### pallet-multi-asset-bounties

Asset Hub. MultiAssetBounties.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `MultiAssetBounties.ChildBountiesValuePerParent`, `MultiAssetBounties.Bounties` | ChildBountiesValuePerParent does not exceed the recorded parent bounty value. |
| Count | `MultiAssetBounties.ChildBountiesPerParent`, `MaxActiveChildBountyCount` | ChildBountiesPerParent does not exceed MaxActiveChildBountyCount. Use the input constant from the pinned profile before registering the value-only projection. |
| Join | `MultiAssetBounties.Bounties`, `MultiAssetBounties.BountyCount` | Each Bounties key is below BountyCount. |
| Join | `MultiAssetBounties.ChildBounties`, `MultiAssetBounties.Bounties` | Each MultiAssetBounties.ChildBounties key (parent, child) has a MultiAssetBounties.Bounties[parent] record after block execution. |

#### pallet-preimage

Relay, Asset Hub and Collectives. Preimage.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Hash | `Preimage.PreimageFor` | For every PreimageFor[(hash, len)] entry, the decoded byte vector has len bytes and its Blake2-256 equals hash. Exclude the SCALE vector length prefix from the bytes being hashed. Cache the raw byte-vector hash by row version and check the decoded vector length. |
| Join | `Preimage.RequestStatusFor`, `Preimage.PreimageFor` | For each Preimage.RequestStatusFor entry, Unrequested.len or Requested.maybe_len=Some(len) requires PreimageFor[(hash, len)] to exist. Requested.maybe_len=None is a pending request. This check covers RequestStatusFor and does not assume all legacy StatusFor rows have migrated. Select only the current request-status map for this check. Pending requests do not require a byte row. |

#### pallet-scheduler

Asset Hub and Collectives. Scheduler.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Scheduler.Lookup`, `Scheduler.Agenda` | Every Lookup address resolves to an Agenda task with the same name, and each stored named task points back through Lookup. Join by block and slot. Skip empty slots and compare names in both directions. |
| Count | `Scheduler.Retries` | For each Retries entry, remaining is at most total_retries. |
| Join | `Scheduler.Retries`, `Scheduler.Agenda` | Each stored Retries task address resolves to an occupied Agenda slot after the scheduler has completed its per-block processing. |

#### pallet-whitelist

Relay and Asset Hub. Whitelist.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Whitelist.WhitelistedCall`, `Preimage.RequestStatusFor`, `Preimage.StatusFor` | Each WhitelistedCall has a live preimage request in the configured preimage provider. The bytes may still be unavailable while requested. Use the runtime's current and legacy request adapters when supported. A request count must be positive, and the preimage bytes may still be missing. |

#### pallet-identity

People. Identity.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Identity.SuperOf`, `Identity.SubsOf` | Identity.SuperOf and SubsOf agree on every recorded parent and sub-account association. Index sub-account IDs from SubsOf and validate both sides of the mapping. |
| Join | `Identity.UsernameInfoOf`, `Identity.PendingUsernames` | No username exists in both UsernameInfoOf and PendingUsernames. |
| Count | `Identity.IdentityOf` | Within an IdentityOf registration, judgements are strictly ordered by registrar index. |
| Join | `Identity.UnbindingUsernames`, `Identity.UsernameInfoOf` | Every UnbindingUsernames key has a corresponding UsernameInfoOf record. |
| Join | `Identity.UsernameOf`, `Identity.UsernameInfoOf` | When UsernameOf identifies an account's primary username, UsernameInfoOf records the same account as its owner. |

#### people-polkadot-runtime

People. Coinage, People and ChunksManager.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Coinage.AssetToInstance`, `Coinage.Instances` | Each Coinage.AssetToInstance key points to an Instances record with the same asset ID, and each instance appears under its recorded asset ID. |
| Reduce | `People.Keys`, `People.CounterForKeys` | People.CounterForKeys equals the number of People.Keys entries. |
| Join | `ChunksManager.Chunks`, `ChunksManager.ChunkPageHashes`, migration completion | For each existing ChunksManager.Chunks page (ring exponent, index), ChunkPageHashes has a commitment for that key once the hash initialization migration is complete. A commitment can exist before its page is uploaded. Verify every uploaded page has a commitment. Accept commitments for future uploads. |

#### collectives-polkadot-runtime

Collectives. Alliance proposal holds and collective vote references.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Group | `AllianceMotion.CostOf`, `Balances.Holds`, Alliance proposal hold reason | Group AllianceMotion.CostOf tickets by proposer. The sum of each proposer's stored ticket amounts equals their Balances.Holds amount for AllianceProposalHoldReason. Treat a missing hold as zero and check accounts on either side. Project each ticket by proposer and compare over the union of ticket and hold owners. |
| Join | `FellowshipCollective.Voting`, `FellowshipReferenda.ReferendumInfoFor`, `AmbassadorCollective.Voting`, `AmbassadorReferenda.ReferendumInfoFor` | Each poll ID in FellowshipCollective.Voting or AmbassadorCollective.Voting exists in FellowshipReferenda.ReferendumInfoFor or AmbassadorReferenda.ReferendumInfoFor respectively. A completed referendum can still have vote rows. |

### Messaging and migrations

#### cumulus-pallet-parachain-system

All four parachains. ParachainSystem.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `ParachainSystem.UnincludedSegment`, `ParachainSystem.AggregatedUnincludedSegment` | Sum ump_msg_count and ump_total_bytes over ParachainSystem.UnincludedSegment, and sum hrmp_outgoing message counts and bytes by recipient. Match those sums to AggregatedUnincludedSegment.used_bandwidth, treating an absent tracker and missing recipient totals as zero. Reuse the deployed bandwidth arithmetic. Compare the bandwidth counters independently of the tracker watermark and go-ahead fields. |

#### cumulus-pallet-xcmp-queue

All four parachains. XcmpQueue.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `XcmpQueue.QueueConfig` | QueueConfig satisfies 0 < resume_threshold < suspend_threshold <= drop_threshold. |
| Read | `XcmpQueue.OutboundXcmpStatus` | Para IDs in OutboundXcmpStatus are unique. |
| Read | `XcmpQueue.OutboundXcmpStatus` | Each OutboundXcmpStatus entry has first_index <= last_index. |
| Group | `XcmpQueue.OutboundXcmpStatus`, `XcmpQueue.OutboundXcmpMessages` | For each OutboundXcmpStatus recipient, the stored OutboundXcmpMessages page indices are exactly the half-open range [first_index, last_index). Every stored page belongs to a listed recipient. SignalMessages are separate. Index pages by recipient. Compare count and bounds instead of expanding the range into hypothetical page keys. |

#### pallet-message-queue

All five. MessageQueue.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Graph | `MessageQueue.BookStateFor`, `MessageQueue.ServiceHead` | BookStateFor records with ready_neighbours form one circular doubly linked ring. Every link is reciprocal, ServiceHead lies in that ring, and ServiceHead is absent if the ring is empty. Validate reciprocal links and bounded reachability from the head. An empty ring requires the head to be absent. |
| Count | `MessageQueue.BookStateFor` | Each BookStateFor record satisfies begin <= end and end - begin <= count. |
| Group | `MessageQueue.BookStateFor`, `MessageQueue.Pages` | For each queue origin, BookStateFor.message_count equals the sum of Pages.remaining across that origin's retained pages, including overweight pages outside the ready range. Treat a missing book or empty page range as zero for the corresponding total. Group remaining counts by origin, including pages outside the ready range. |

#### pallet-xcm

All five. XcmPallet on Relay and PolkadotXcm on the parachains.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Join | `Queries`, `QueryCounter` | Every stored Queries identifier allocated by the pallet is below QueryCounter, accounting for its configured counter semantics. Track the maximum allocated on-chain query ID. |
| Count | `AssetTraps` | Every persisted AssetTraps counter is positive. |
| Keyed | `CurrentMigration`, `SupportedVersion`, `VersionNotifiers`, `VersionNotifyTargets`, XCM key version | When PolkadotXcm.CurrentMigration or XcmPallet.CurrentMigration is absent in a reviewed XCM profile, keys in SupportedVersion, VersionNotifiers and VersionNotifyTargets use the runtime's XCM_VERSION as their first key component. Resolve the migration control first. Evaluate key versions after migration completion. |
| Count | `AuthorizedAliases`, `MaxAuthorizedAliases` | The aliaser list in each AuthorizedAliases entry stays within MaxAuthorizedAliases. |

#### pallet-xcm-bridge-hub-router

Asset Hub. ToKusamaXcmRouter.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Read | `ToKusamaXcmRouter.Bridge`, minimum delivery fee factor | Bridge.delivery_fee_factor is at least the minimum delivery fee factor. |

#### pallet-migrations

Relay, Asset Hub and People. MultiBlockMigrations.

| Work | Storage and profile inputs | Predicate and implementation notes |
| --- | --- | --- |
| Extend | `MultiBlockMigrations.Cursor`, existing FRAME migration controls | A stored MultiBlockMigrations.Cursor in the Stuck variant is a migration-health violation. Reuse Asset Hub's stuck classification. Extend to Relay and People only after verifying their cursor and control profiles. |
