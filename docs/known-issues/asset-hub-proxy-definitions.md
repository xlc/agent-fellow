# Asset Hub proxy lists contain duplicate and self-delegating definitions

Verified on 11 December 2026 at finalized Asset Hub block **24,261,329** (`0x4fde095213533229147a403456e19f42fa612b130369dd2d13e219df5312e3b8`, runtime spec version `2007000`). Invariant `proxy-integrity`.

The proxy pallet relies on ordered lists for edits and rejects exact duplicates and self-delegation during insertion. The evidence covers list ordering and definitions. The runtime can reserve a pure proxy’s initial deposit on its creator, so the owner’s own reserve alone cannot establish a deposit shortfall. [Proxy insertion rules](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/proxy/src/lib.rs#L845-L865) · [Existing sorting issue](https://github.com/polkadot-fellows/runtimes/issues/1298)

## Root cause and current status

**The migration-created defects remain, and unsorted lists still make normal edits unsafe.** Before the Asset Hub migration, the sampled Relay records already contained the four self-delegations. Asset Hub already held one copy of several proxy definitions. By Asset Hub block 12,000,000, after migration, the affected lists had the same duplicates, self-delegations and descending pairs seen now. The [migration appended incoming Relay definitions to existing Asset Hub definitions and wrote the combined list](https://github.com/polkadot-fellows/runtimes/blob/39ba53bf5/pallets/ah-migrator/src/proxy.rs#L58-L109) without sorting, deduplicating or excluding self-delegations.

At finalized Asset Hub block 24,280,244 (runtime `2007001`), all 11 listed lists still had the recorded defects. The current [proxy insertion uses binary search](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/proxy/src/lib.rs#L845-L865), which requires sorted input; a legacy unsorted list can therefore still admit a duplicate or reject an edit incorrectly. New self-delegations through this call are rejected. The [sorting migration remains open](https://github.com/polkadot-fellows/runtimes/issues/1298); sorting alone will not remove stored duplicates or self-delegations.

## Remediation status

Migration required. [Runtimes #1298](https://github.com/polkadot-fellows/runtimes/issues/1298) tracks sorting; [runtimes #1421](https://github.com/polkadot-fellows/runtimes/issues/1421) tracks disposition of stored duplicate and self-delegating definitions. Migration design is deferred.

## Evidence

These are the 11 affected proxy lists. Positions are zero-based, and the definitions retain on-chain order. Three lists contain descending pairs, five contain duplicates, and four contain self-delegation. One list contains both descending and duplicate pairs.

| Account | Descending positions | Duplicate positions | Self-delegating positions |
| --- | --- | --- | --- |
| `12RP5AAF8TEb4qVBgiAgJXMVF8NzYZZPD8XftcKD7sM153E7` | None | 0 and 1 | None |
| `13x8PGYRTPJFebYJxsCZaEHe5qAK8NkB7zmDVq68Hkf8a7Wx` | None | None | 0 |
| `14p5wJZRNR6t8d2rp3kFCdEjvj4oToGhydgpFaXhJ47tkg3N` | None | 0 and 1 | None |
| `15UQ1nhCRRJoWf1C4LBraqCVXS91qPiWLiWQfnS3k8Dk4R79` | 0 and 1 | None | None |
| `15wE6FKHd4vS6PUVohpJdtW3M3CGq1yatMaYBodpPkLdQJfu` | 1 and 2 | 0 and 2, 1 and 3 | None |
| `1639FjZ7nH9ZHHLZ61FUTtZ96YbUh17BJYLrYduEpxXkxubM` | None | None | 0 |
| `1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w` | None | 0 and 1 | None |
| `1L6ojT4Lce8ptVs6T89cirL6oAiHhGjssKH4Yg3NjBmbzQ2` | None | None | 0 |
| `1gkCnEzXoqjf9Q5bARssApKfw7uii8pyNTME4PbaSWYpjGB` | 1 and 2 | None | None |
| `1q9xnTJVT467wrg7aqcBhvwqGZtPFEXN9zPnW8QWzDtfrYK` | None | None | 0 |
| `1tCybVtS7otBAK5CnbDwJQumWmfEWTCXRaYZM9UtihTQ1Dt` | None | 0 and 1 | None |

| Account | Position | Delegate | Proxy type | Delay |
| --- | ---: | --- | --- | ---: |
| `12RP5AAF8TEb4qVBgiAgJXMVF8NzYZZPD8XftcKD7sM153E7` | 0 | `16Cf2SMFkWMApL7fiaiu3nSFiVk3wZoNHn7QTzTL1KvLDMcT` | `Any` | 0 |
| `12RP5AAF8TEb4qVBgiAgJXMVF8NzYZZPD8XftcKD7sM153E7` | 1 | `16Cf2SMFkWMApL7fiaiu3nSFiVk3wZoNHn7QTzTL1KvLDMcT` | `Any` | 0 |
| `13x8PGYRTPJFebYJxsCZaEHe5qAK8NkB7zmDVq68Hkf8a7Wx` | 0 | `13x8PGYRTPJFebYJxsCZaEHe5qAK8NkB7zmDVq68Hkf8a7Wx` | `Staking` | 0 |
| `14p5wJZRNR6t8d2rp3kFCdEjvj4oToGhydgpFaXhJ47tkg3N` | 0 | `136DRQKQtfX8fN4BTY5tLwCBYogMrA9ZUVSQWhaKrfAWx231` | `Any` | 0 |
| `14p5wJZRNR6t8d2rp3kFCdEjvj4oToGhydgpFaXhJ47tkg3N` | 1 | `136DRQKQtfX8fN4BTY5tLwCBYogMrA9ZUVSQWhaKrfAWx231` | `Any` | 0 |
| `15UQ1nhCRRJoWf1C4LBraqCVXS91qPiWLiWQfnS3k8Dk4R79` | 0 | `15NFu9WWQrPa91KAZkWFQ7EKKxt9d9b4VXhEsRsBcwCXSiCD` | `Any` | 0 |
| `15UQ1nhCRRJoWf1C4LBraqCVXS91qPiWLiWQfnS3k8Dk4R79` | 1 | `1quYcSgcTWQG3n97WSB5zwJNnbxVo93vHz1LzsAmS7TAqX7` | `Any` | 0 |
| `15wE6FKHd4vS6PUVohpJdtW3M3CGq1yatMaYBodpPkLdQJfu` | 0 | `14SJKTQrAtGab24N23oPiyWgTZS8te855a7k4tG1MH4tYoiT` | `Any` | 0 |
| `15wE6FKHd4vS6PUVohpJdtW3M3CGq1yatMaYBodpPkLdQJfu` | 1 | `15GYsBBaMpKzFga3YXLYoioGQ4VKucj9YdckTBeTonJeeHDM` | `Staking` | 0 |
| `15wE6FKHd4vS6PUVohpJdtW3M3CGq1yatMaYBodpPkLdQJfu` | 2 | `14SJKTQrAtGab24N23oPiyWgTZS8te855a7k4tG1MH4tYoiT` | `Any` | 0 |
| `15wE6FKHd4vS6PUVohpJdtW3M3CGq1yatMaYBodpPkLdQJfu` | 3 | `15GYsBBaMpKzFga3YXLYoioGQ4VKucj9YdckTBeTonJeeHDM` | `Staking` | 0 |
| `1639FjZ7nH9ZHHLZ61FUTtZ96YbUh17BJYLrYduEpxXkxubM` | 0 | `1639FjZ7nH9ZHHLZ61FUTtZ96YbUh17BJYLrYduEpxXkxubM` | `NonTransfer` | 0 |
| `1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w` | 0 | `1hkaHzNfdFduPHZbn3bdE99JGphbrYKR2NRkqqjqNJgD1FC` | `Any` | 0 |
| `1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w` | 1 | `1hkaHzNfdFduPHZbn3bdE99JGphbrYKR2NRkqqjqNJgD1FC` | `Any` | 0 |
| `1L6ojT4Lce8ptVs6T89cirL6oAiHhGjssKH4Yg3NjBmbzQ2` | 0 | `1L6ojT4Lce8ptVs6T89cirL6oAiHhGjssKH4Yg3NjBmbzQ2` | `Staking` | 0 |
| `1gkCnEzXoqjf9Q5bARssApKfw7uii8pyNTME4PbaSWYpjGB` | 0 | `1McK1Cm3kLVJvmhRqKwn4g3CNrCBtwaCM1WayUcsnXa3gQD` | `Staking` | 0 |
| `1gkCnEzXoqjf9Q5bARssApKfw7uii8pyNTME4PbaSWYpjGB` | 1 | `12LazA1gqjcS1jwLo8weHb5wQHDRCg1B3oJTXG2dgRPhyPve` | `Governance` | 0 |
| `1gkCnEzXoqjf9Q5bARssApKfw7uii8pyNTME4PbaSWYpjGB` | 2 | `1McK1Cm3kLVJvmhRqKwn4g3CNrCBtwaCM1WayUcsnXa3gQD` | `Any` | 0 |
| `1q9xnTJVT467wrg7aqcBhvwqGZtPFEXN9zPnW8QWzDtfrYK` | 0 | `1q9xnTJVT467wrg7aqcBhvwqGZtPFEXN9zPnW8QWzDtfrYK` | `Staking` | 0 |
| `1tCybVtS7otBAK5CnbDwJQumWmfEWTCXRaYZM9UtihTQ1Dt` | 0 | `12w4jGrxQuWRqHr1dCoJZS8Ez8eoUdqVbCA7n1ze584umJoy` | `Any` | 0 |
| `1tCybVtS7otBAK5CnbDwJQumWmfEWTCXRaYZM9UtihTQ1Dt` | 1 | `12w4jGrxQuWRqHr1dCoJZS8Ez8eoUdqVbCA7n1ze584umJoy` | `Any` | 0 |
