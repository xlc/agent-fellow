# Asset Hub native holds exceed reserved balances

Verified on 11 December 2026 at finalized Asset Hub block **24,261,329** (`0x4fde095213533229147a403456e19f42fa612b130369dd2d13e219df5312e3b8`, runtime spec version `2007000`). Invariant `balance-holds-covered`.

The balances pallet adjusts an account’s reserved balance when a native hold changes. The sum of the recorded holds should fit within `System.Account.data.reserved`. `Staking` is a recorded hold reason on 41 affected accounts. Recorded hold reasons identify the stored entries. [Balances hold accounting](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/balances/src/impl_fungible.rs#L295-L337)

## Root cause and current status

**The shortfalls remain live; the creation mechanism is not fully closed.** A read at finalized block 24,280,244 (runtime `2007001`) found all 43 listed accounts still short. At Asset Hub block 12,000,000, 12 were already short and 31 were covered. Forty-one had a `Proxy.Proxies` deposit record, but that association alone does not establish the cause of every shortfall.

For the first listed account, block 12,393,031 had a 20.041 DOT recorded proxy deposit and a 12,041.2261002539 DOT staking hold exactly equal to its reserved balance. At block 12,393,032, adding a proxy changed the recorded proxy deposit to 0.20106 DOT and emitted `Balances.Unreserved` for 19.83994 DOT. The staking hold stayed fixed and the reserve fell by that amount. The proxy deposit had no separate reserve backing before the call. The [proxy migration wrote the recorded deposit directly](https://github.com/polkadot-fellows/runtimes/blob/39ba53bf5/pallets/ah-migrator/src/proxy.rs#L85-L109), and the [proxy update reconciles it through the shared reserve](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/proxy/src/lib.rs#L845-L880). Any remaining unbacked legacy deposit can produce the same result when updated; the affected account list is not proof that all such deposits have been exhausted.

Two `Preimage` hold cases show another route. Account `133VgJJgp1s9wxLqgCFxYx6T873hZQNchJM9tmbU6NkYaaqW` lost its entire 480.58642 DOT reserve at block 12,258,345 while its 0.80242 DOT hold stayed. Account `12GkpkHocU4y1vFV2CpnA2AhkjzGGRtwucHFY77A5yyiQKp5` lost its 1 DOT reserve at block 11,799,225 while its 0.80213 DOT hold stayed. Both changes emitted `Balances.Unreserved`, showing another shared-reserve overlap, but the responsible call was not conclusively decoded. The 0.4466536017 DOT `Staking` case for `15akrup6APpRegG1TtWkYVuWHYc37tJ8XPN61vCuHQUi65Mx` arose in finalization at block 10,258,049 when its entire reserve was unreserved; the responsible pallet path has not been isolated.

## Remediation status

Private runtime/security triage is needed for the still-reachable reserve release. A separate state repair will be needed for existing shortfalls; its accounting treatment and scope are deferred. Do not assume that lowering recorded holds or increasing reserved balances is safe without reconciling the corresponding obligations and total balances.

## Evidence

The full snapshot scan covered 3,949,907 hold rows and 1,959,351 account rows. A separate read verified all 43 affected accounts listed here. The combined shortfall was 662.0856736017 DOT.

| Account | Recorded holds by reason (DOT) | Total held | Reserved | Shortfall |
| --- | --- | ---: | ---: | ---: |
| `15DJ6BzNKGYKtScD77hC1NEWe6iybp89A96kchPtkWyFWXLg` | `Staking.Staking` (15,113.6910275376) | 15,113.6910275376 | 15,093.8510875376 | 19.83994 |
| `1ZyhbSPMDMMuveHErhmd4XR4YK7r23E1kwn1RQzhp2EnSme` | `Staking.Staking` (15,692.013223476) | 15,692.013223476 | 15,672.173283476 | 19.83994 |
| `13qsqBRWCaH12UsuKuaLuvW9M29FRjfxtZMmMMZLLi9JmyZc` | `Staking.Staking` (16,796.8820789146) | 16,796.8820789146 | 16,777.0424689146 | 19.83961 |
| `12WLDL2AXoH3MHr1xj8K4m9rCcRKSWKTUz8A4mX3ah5khJBn` | `Staking.Staking` (7,920,898) | 7,920,898 | 7,920,878.16138 | 19.83862 |
| `12x2JzNyvQsRkKF6dG8FS5rtXMYatGT74ro6kW6AVdXdL8u9` | `Staking.Staking` (5,000,700) | 5,000,700 | 5,000,680.16138 | 19.83862 |
| `13c1FsantxSuaNocA6pUsAxiinHSVp2m7hUVg1EJSwxf2L2j` | `Staking.Staking` (3,960,104.1823840837) | 3,960,104.1823840837 | 3,960,084.3437640837 | 19.83862 |
| `13yk62yQYctYsRPXDFvC5WzBtanAsHDasenooLAxKvf5bNkK` | `Staking.Staking` (7,920,924.7370765711) | 7,920,924.7370765711 | 7,920,904.8984565711 | 19.83862 |
| `14Ns6kKbCoka3MS4Hn6b7oRw9fFejG8RH5rq5j63cWUfpPDJ` | `Staking.Staking` (6,601,000.3936570326) | 6,601,000.3936570326 | 6,600,980.5550370326 | 19.83862 |
| `15fUbpx8ooAWN1mZK6jN4cjeAS3a5remWPmctDu9KRBshhqA` | `Staking.Staking` (3,960,385) | 3,960,385 | 3,960,365.16138 | 19.83862 |
| `16GMHo9HZv8CcJy4WLoMaU9qusgzx2wxKDLbXStEBvt5274B` | `Staking.Staking` (7,921,000.5625477206) | 7,921,000.5625477206 | 7,920,980.7239277206 | 19.83862 |
| `16PwWCQsBRTduCFzPt5y6wfHCGxFPFHAKwF97ZQCinGqHLYm` | `Staking.Staking` (3,960,737.0020315143) | 3,960,737.0020315143 | 3,960,717.1634115143 | 19.83862 |
| `16exbdjFr5x9CfPXHztZA3HUzQGNiFggfZFLM1k33QZW8gK7` | `Staking.Staking` (3,960,917) | 3,960,917 | 3,960,897.16138 | 19.83862 |
| `1GVe7pAK2Pc4TVGuPBYbEU82VmaiQhKjFTzECpX7GGXgzBB` | `Staking.Staking` (9,243,878) | 9,243,878 | 9,243,858.16138 | 19.83862 |
| `13Fv7btqKR2NQVZSaJAK1DhxKpxgjzE8twaWnwDk8B1u6voR` | `Staking.Staking` (6,600,970.5022039588) | 6,600,970.5022039588 | 6,600,950.6639139588 | 19.83829 |
| `13SkL2uACPqBzpKBh3d2n5msYNFB2QapA5vEDeKeLjG2LS3Y` | `Staking.Staking` (9,241,000.6607829548) | 9,241,000.6607829548 | 9,240,980.8224929548 | 19.83829 |
| `14NSRugu2B7XPwcyPTFsDsBodZb72NgrhMih6ith8dSSGmfc` | `Staking.Staking` (9,240,900) | 9,240,900 | 9,240,880.16171 | 19.83829 |
| `14gAowz3LaAqYkRjqUZkjZUxKFUzLtN2oZJSfr3ziHBRhwgc` | `Staking.Staking` (7,920,900.5233842646) | 7,920,900.5233842646 | 7,920,880.6850942646 | 19.83829 |
| `15FZotswrG9r6KQvBPb5Y3ybs6CA5FLbFbyzhk4ABfgDup22` | `Staking.Staking` (7,920,970.3973637849) | 7,920,970.3973637849 | 7,920,950.5590737849 | 19.83829 |
| `166JJ1tU9JsjsjvKQ6shhvv54L46BDJq2G6HXmauzwu4AvJh` | `Staking.Staking` (7,920,999.7306250067) | 7,920,999.7306250067 | 7,920,979.8923350067 | 19.83829 |
| `1tZzPmcq8Auisttygmg9g6tPMtrh9i3b22D3tKXvde7ibRB` | `Staking.Staking` (8,550,000) | 8,550,000 | 8,549,980.16303 | 19.83697 |
| `1ArdZJtNUrZsfidfn1t69xHaSWwzf6PQNdLEUpcnVmbkZc5` | `Staking.Staking` (11,498.3938880769), `StakingRcClient.Keys` (60.096) | 11,558.4898880769 | 11,538.8519980769 | 19.63789 |
| `16DuQNYsgfsAZcg1BARVEbuvKazmZJoDo3UWDWQ2Wmdmvw4S` | `Staking.Staking` (1,557,522.4569689496) | 1,557,522.4569689496 | 1,557,503.0194789496 | 19.43749 |
| `13oSJ635GZos8UYrrcwXtp3XWC1G3XHrPvN6skMLdxzUr4sr` | `Staking.Staking` (4,663,906.2494376219) | 4,663,906.2494376219 | 4,663,887.6142076219 | 18.63523 |
| `13sWwbe5kdHSEdmboCdeeXnk532i7HN67evcN1pPKM5BnFTR` | `Staking.Staking` (4,696,550.1976653977) | 4,696,550.1976653977 | 4,696,531.5624353977 | 18.63523 |
| `12WW2nRdq2Xbe6Rjz5A8d9Wcp7fwRg7GFNEU392L9Zy6YtLM` | `Staking.Staking` (5,717,058.2033361142) | 5,717,058.2033361142 | 5,717,039.7688361142 | 18.4345 |
| `13aUbVbnthMvYuSLUbfK6eTQWaDWLriRrP89ExD17Ep19BkK` | `Staking.Staking` (5,499,433.0349816261) | 5,499,433.0349816261 | 5,499,414.6004816261 | 18.4345 |
| `12K2F1PeLUiVmt7GfBgiQvtGP4HbtUJ55cLvwbybE8W3nau5` | `Staking.Staking` (5,836,438.3608352781) | 5,836,438.3608352781 | 5,836,419.9273252781 | 18.43351 |
| `156U1ffF2ZSR5sBpYNUxvXu3rprh4x4of3WdYuBcReD87qcc` | `Staking.Staking` (5,789,535.1440051032) | 5,789,535.1440051032 | 5,789,516.7104951032 | 18.43351 |
| `12ZMM3vPtEwqmNgzjLqELYYeCvoP1cpf3yn2qwD9J8K1Q4pn` | `Staking.Staking` (6,604,652.6465875422) | 6,604,652.6465875422 | 6,604,634.4128175422 | 18.23377 |
| `1vTfju3zruADh7sbBznxWCpircNp9ErzJaPQZKyrUknApRu` | `Staking.Staking` (4,800,000) | 4,800,000 | 4,799,985.11204 | 14.88796 |
| `13Xo4xYdMRQQoWD7TA9yCDHG1BXqQFvnjeGvU6LHhRhUsBhQ` | `Staking.Staking` (8,100,000) | 8,100,000 | 8,099,985.1127 | 14.8873 |
| `14AoK8VSrHFxZijXhZGSUipHzZbUgo2AkmEaviD9yxTb1ScX` | `Staking.Staking` (8,500,000) | 8,500,000 | 8,499,985.1127 | 14.8873 |
| `14UpRGUeAfsSZHFN63t4ojJrLNupPApUiLgovXtm7ZiAHUDA` | `Staking.Staking` (9,600,000) | 9,600,000 | 9,599,985.1127 | 14.8873 |
| `14etN8LW2YB2WA7yBYDecyLFPpxMSaeV1nhxYbJi8uMJcfkD` | `Staking.Staking` (9,600,000) | 9,600,000 | 9,599,985.1127 | 14.8873 |
| `11Q7ismkHUbbUexpQc4DgTvedfsh8jKMDV7jZZoQwv57NLS` | `Staking.Staking` (8,399,949.8140270451) | 8,399,949.8140270451 | 8,399,934.9270570451 | 14.88697 |
| `15j4dg5GzsL1bw2U2AWgeyAk6QTxq43V7ZPbXdAmbVLjvDCK` | `Staking.Staking` (7,920,963.4033624902) | 7,920,963.4033624902 | 7,920,960.9960724902 | 2.40729 |
| `138SnSYhxMUyAafW7QVnBxHiZtEjQXA1zbbE8jUayJ8e2Fer` | `Staking.Staking` (10,001) | 10,001 | 10,000.00066 | 0.99934 |
| `14xso8KpEUMD174VA7FQR9qSK5fg2tHGsQ1ftF3LVTC4R4vy` | `Staking.Staking` (100,001) | 100,001 | 100,000.00066 | 0.99934 |
| `1Kmfp4pKbspNG94nLgUzdoz526uMh9RojCNoFKr1GXrgodo` | `Staking.Staking` (100,001) | 100,001 | 100,000.00066 | 0.99934 |
| `133VgJJgp1s9wxLqgCFxYx6T873hZQNchJM9tmbU6NkYaaqW` | `Preimage.Preimage` (0.80242) | 0.80242 | 0 | 0.80242 |
| `12GkpkHocU4y1vFV2CpnA2AhkjzGGRtwucHFY77A5yyiQKp5` | `Preimage.Preimage` (15.26375), `MultiAssetBounties.CuratorDeposit` (200) | 215.26375 | 214.46162 | 0.80213 |
| `15akrup6APpRegG1TtWkYVuWHYc37tJ8XPN61vCuHQUi65Mx` | `Staking.Staking` (0.4466536017) | 0.4466536017 | 0 | 0.4466536017 |
| `16XHLnbTwYzNdjVDKBjJ991qGycqG6ztsqdUQmYid18FJqNw` | `Staking.Staking` (13,683.0627079211) | 13,683.0627079211 | 13,682.8457079211 | 0.217 |
