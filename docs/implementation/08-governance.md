# Fellowship governance

## Transaction preparation fixtures

Exercise transaction preparation through a test-only target for Fellowship retention tracks 11 and 13. Use a test signer, simulated broadcast, and recorded Collectives evidence for inline submissions, decision deposits, and proxied votes. Compare the prepared proxy submission and vote with recorded calls and track terms. Keep the test target out of the service's live target registration. [Finalized extrinsic inspector](../operations.md#inspect-a-finalized-governance-extrinsic) · [Fellowship referendum fixtures](../../tests/governance/fellowship-referenda.test.ts)

## Blocked live Pause adapter

The live adapter requires deployed Collectives Pause tracks and a restricted proxy for the bot, plus the Asset Hub Pause call and its accepted enactment origin. Verify these prerequisites on the intended chains at pinned finalized blocks. The upstream changelog lists the Asset Hub kill switch under Unreleased. [Collectives Pause track work](https://github.com/polkadot-fellows/runtimes/pull/1411) · [Fellowship runtime changelog](https://github.com/polkadot-fellows/runtimes/blob/main/CHANGELOG.md)

Before enabling signing, verify the adapter's authorized call and destination, enactment origin, proxy permissions, voter eligibility, proposal representation, fees, deposits, and finalized receipts against the deployed runtimes. [Runtime inspection procedures](../operations.md#fellowship-pause-support)
