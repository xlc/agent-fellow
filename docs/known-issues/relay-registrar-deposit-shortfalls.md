# Relay registrar deposits exceed manager reserves

Verified on 11 December 2026 at finalized Relay block **34,260,225** (`0x5a2bc48cfdf43a7013d6d58854c429485535a7841897ce0b2a07dd0c155e8aac`, runtime spec version `2007000`). Invariant `registrar-deposits-covered`.

The registrar reserves nonzero local registration deposits against the recorded manager. The comparison sums the deposits in `Registrar.Paras` by manager and gives each manager credit for their entire `System.Account.data.reserved`, including amounts that may back other obligations. This makes the measured shortfall a lower bound. [Registrar deposit accounting](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/polkadot/runtime/common/src/paras_registrar/mod.rs#L763-L831)

## Root cause and current status

**The deposits remain underbacked; the observed lease-expiry trigger is historical.** All 21 listed managers were still short at finalized Relay block 34,266,641 (runtime `2007001`). One manager was already short before the Asset Hub migration, at block 28,490,000. Twelve were short by block 30,000,000 and all 21 by block 34,260,225, so the records do not share one creation block.

For manager `16Uja2QSRQthSN2ttGfawQVDFp9tQ2HwP94HXfgbqRtZ7Hhm`, the pre-migration reserve covered both para 3377's 3,245.826 DOT registrar deposit and a 10,129 DOT lease obligation. After migration, the reserve was exactly 3,245.826 DOT while `Slots.Leases` still recorded 10,129 DOT. At Relay block 31,161,600, `Slots.NewLeasePeriod` removed the final lease and emitted `Balances.Unreserved` for 3,245.826 DOT. The registrar record remained, leaving no reserve. The [migration retained registrar deposits on Relay](https://github.com/polkadot-fellows/runtimes/blob/39ba53bf5/pallets/rc-migrator/src/accounts.rs#L772-L835), while [lease expiry unreserves its amount](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/polkadot/runtime/common/src/slots/mod.rs#L232-L275) from the same aggregate reserve. Small deficits also arose when the migration [used reserved balance to fund existential deposits](https://github.com/polkadot-fellows/runtimes/blob/39ba53bf5/pallets/rc-migrator/src/accounts.rs#L810-L876). These paths explain examples, not every manager individually.

At finalized block 34,266,909, the 10 remaining `Slots.Leases` keys held only empty lists or zero-value system leases. No positive lease remains for the observed expiry path to consume. Existing registrar shortfalls still require state repair; other future reserve changes have not been ruled out.

## Remediation status

State repair required for the underbacked deposits. The funding source and meaning of each recorded deposit must be reconciled before changing balances or `Registrar.Paras`; migration design is deferred.

## Evidence

All 21 affected managers are listed with their recorded deposit per para ID. The combined shortfall was 15,347.006 DOT.

| Manager | Para IDs and deposits (DOT) | Total recorded | Reserved | Shortfall |
| --- | --- | ---: | ---: | ---: |
| `16Uja2QSRQthSN2ttGfawQVDFp9tQ2HwP94HXfgbqRtZ7Hhm` | 3377 (3,245.826) | 3,245.826 | 0 | 3,245.826 |
| `1TpMimWf8NvrusAQ36hVdgMpYhhtojg5Nw41CuVxG2zHPDg` | 3388 (3,245.826) | 3,245.826 | 145.826 | 3,100 |
| `1EdsnniYSKNjHNAvDgvBfRNzKnSzi6kgsHQFCG4PhAyyJWH` | 2003 (646.914), 2046 (690.178) | 1,337.092 | 0 | 1,337.092 |
| `124TU2Mp6wZvbr3mQoyq6fi7zRrC8nP31PT3SUNBZScning3` | 2090 (1,064.124) | 1,064.124 | 0 | 1,064.124 |
| `14bEKMdGLwGKNTz4BtT7venXZ4RcXdGfBSdEYrJLPNoHRvoK` | 2037 (934.89), 3361 (100) | 1,034.89 | 0 | 1,034.89 |
| `14gZicKnmFj3238utrQ6B7CGWBeNGntKUyoUHqoTN85FnHWk` | 2032 (999.665) | 999.665 | 0 | 999.665 |
| `1zunQTaRifL1XULrRLPgSbf6YbkZnjeJiQfwZuxVoJR5mhA` | 2035 (709.25), 2041 (100) | 809.25 | 0 | 809.25 |
| `152deMvsN7wxMbSmdApsds6LWNNNGgsJ8TTpZLTD2ipEHNg3` | 2013 (771.567) | 771.567 | 0 | 771.567 |
| `12EXcpt1CwnSAF9d7YWrh91bQw6R5wmCpJUXPWi7vn2CZFpJ` | 2019 (757.831) | 757.831 | 0 | 757.831 |
| `16AjunUasoBZKWkDnHvNEALGUgGuzC92j7LJoLu9qBSUJB2e` | 2051 (682.849) | 682.849 | 0 | 682.849 |
| `16guczBNFQAYhupkTJ75zq9MA4WgYudN9Pc43kyrekqw9WA6` | 2091 (571.852) | 571.852 | 0 | 571.852 |
| `15Q7heNtPy5vaZ79c3eUt7M42Ao3okf7PKKdRDULBz3Z4UyF` | 2092 (1,132.37) | 1,132.37 | 763.37 | 369 |
| `13B8Tdhi4EuruwzVt3gdcTopXpqbUzmncutiQKKNbd8cpU91` | 3378 (3,245.826) | 3,245.826 | 2,895.826 | 350 |
| `15ynbcMgPf7HbQErRz66RDLMuBVdcWVuURhR4SLPiqa6B8jx` | 2104 (1,290.744) | 1,290.744 | 1,140.744 | 150 |
| `1411FgYGWbhkFX6e1Nx36oysyDQ54bzyRxKWWojuVN8VD6rU` | 3370 (1,147.117) | 1,147.117 | 1,047.117 | 100 |
| `15STAT13QDgKjxBQLQ8mjcdYgtSpfR8HyBwiAGmRZpJNKSck` | 2038 (633.983) | 633.983 | 632.973 | 1.01 |
| `16VZhoAxQrmw3hBECt4jiZLSUZeGHUMaL73zkaQibJGtYcPS` | 2009 (100) | 100 | 98.99 | 1.01 |
| `1UzDjgsEkJ1Thzifurdpho5WLjkEV7wN1eoneeN9pFD8G6a` | 2005 (100) | 100 | 98.99 | 1.01 |
| `12QPGkfEcRUxHHYdvmXP32LryVETpFEH6QJn9BspUnt5vnEu` | 3353 (725.469) | 725.469 | 725.459 | 0.01 |
| `13idMQF9FG4Em6L5SD2iMXe3CLRQitjrTh75eXLje8zuhyfu` | 2102 (100) | 100 | 99.99 | 0.01 |
| `15YDeEAMn9GrhgX9DhJXTME9MQPYAcyYRjhXLGdN3dG53swY` | 3366 (984.697) | 984.697 | 984.687 | 0.01 |
