# Fellowship governance

- Exercise transaction preparation through a test-only target for Fellowship retention tracks 11 and 13. Use a test signer, simulated broadcast, and recorded Collectives evidence for inline submissions, decision deposits, and proxied votes. [Finalized extrinsic inspector](../operations.md#inspect-a-finalized-governance-extrinsic) · [Collectives history test](../../tests/governance/history.test.ts)
- Add the live Pause adapter once the upstream Pause track and restricted proxy are deployed and the target runtimes are verified. [Upstream Pause track work](https://github.com/polkadot-fellows/runtimes/pull/1411)

## Acceptance

- Verify the prepared proxy submission and vote against recorded calls and track terms. Keep the test target out of the service’s live target registration.
- Verify the live adapter’s authorized call and destination, enactment origin, proxy permissions, voter eligibility, proposal representation, fees, deposits, and finalized receipts against the deployed runtimes before enabling signing.
