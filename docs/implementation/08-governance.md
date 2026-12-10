# Fellowship governance testing

## TODO

- Exercise the target adapter contract with existing Fellowship retention tracks using controlled fixtures and recorded Collectives evidence. Tracks 11 and 13 have examples for inline submissions, decision deposits, proxied votes, and finalized receipts. Use a test signer and simulated broadcast to exercise transaction preparation and recovery. Keep the fixture target out of the service's live target registration. [Recorded Fellowship examples](../operations.md#inspect-a-finalized-governance-extrinsic)
- Add the live Pause adapter once the upstream Pause track and restricted proxy are available and the target runtimes are verified. Check the authorized call and destination, enactment origin, proxy permissions, voter eligibility, proposal representation, fees, deposits, and finalized receipts. [Upstream Pause track work](https://github.com/polkadot-fellows/runtimes/pull/1411)

## Acceptance

- Exercise best-head and finalized referendum lookup, reuse of an equivalent proposal, submission and vote eligibility, and recovery from an uncertain submission using evidence from an existing track.
- Confirm that recorded receipts distinguish a successful vote or submission from an inner proxy failure. Verify that the core can reconcile an outstanding attempt after restart.
- Confirm that unsupported runtimes and diagnostic accounting results leave live signing unavailable. [Service integration tests](../../tests/integration/chain.test.ts)
