# Invariant generation plan

Review the Polkadot relay, Asset Hub, Coretime, People and Collectives. The inventory covered 233 pallet instances. Of those, 147 advance to invariant design, 55 are inputs to other checks, and 31 are excluded from recurring checks.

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

## Remaining work

1. Specify each pallet invariant, its required storage, and the phases in which it holds. Use the locked pallet's existing state checks where applicable.
2. Specify cross-pallet invariants within each runtime. Start with the relationships below.
3. Compare the incremental checks with a full calculation before enabling live alerts. Exercise migrations and fork recovery where they affect the checks. [Writing invariants](writing-invariants.md)

| Runtime | First cross-pallet checks |
| --- | --- |
| Relay | Session and consensus authority sets, parachain registrations and scheduling. |
| Asset Hub | Native issuance, asset holds and freezes, pool reserves and LP issuance, staking and governance liabilities. |
| Coretime | Broker revenue, balances and outbound forwarding. |
| People | Identity deposits, membership and notification state, Coinage holds. |
| Collectives | Alliance membership and motions, Fellowship and Ambassador referenda and tallies, salary claims and XCM payment status. |
