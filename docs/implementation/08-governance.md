# Fellowship governance

## Blocked live Pause adapter

The live adapter requires deployed Collectives Pause tracks and a restricted proxy for the bot, plus the Asset Hub Pause call and its accepted enactment origin. Verify these prerequisites on the intended chains at pinned finalized blocks. The upstream changelog lists the Asset Hub kill switch under Unreleased. [Collectives Pause track work](https://github.com/polkadot-fellows/runtimes/pull/1411) · [Fellowship runtime changelog](https://github.com/polkadot-fellows/runtimes/blob/main/CHANGELOG.md)

Before enabling signing, verify the adapter's authorized call and destination, enactment origin, proxy permissions, voter eligibility, proposal representation, fees, deposits, and finalized receipts against the deployed runtimes. [Runtime inspection procedures](../operations.md#fellowship-pause-support)
