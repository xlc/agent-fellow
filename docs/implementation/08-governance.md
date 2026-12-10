# 08. Fellowship Pause proposals and voting

Use the core to find or submit an owner-configured Pause referendum and cast the configured Fellowship vote through a restricted proxy. The monitored chain supplies the accounting evidence. The governance chain receives the proposal and vote. A cross-chain Pause call also has an execution destination whose runtime and accepted origin must be verified.

## 1. Establish runtime support

The [finalized Polkadot samples](../operations.md#fellowship-pause-support) establish the current prerequisite failure. Repeat the following checks against a deployment that includes the proposed track and destination pallet before enabling signing.

- Verify the configured governance genesis against the node. At a pinned finalized block, record the block hash, runtime code and metadata identities, and runtime versions used by the supported flow. Verify the exact Fellowship pallet instances, Pause track and enactment origin, submitter and voter eligibility, and the permitted Pause call and enactment timing. For XCM, also verify the execution destination, its runtime and call encoding, and that it accepts the enacted origin. Record the destination metadata and origin requirements used by the approved builder.
- Verify the proxied Fellowship account, delegate, and exact immediate proxy type on chain. Force that type when constructing the proxy call. Check the filter with allowed and denied calls and verify that the delegate has only the intended delegation for that account. Check which account pays fees and which holds each deposit. Identify the actual preimage representation and requirements, including whether a separate decision-deposit call is needed even if its amount is zero.
- Record the storage and events needed to recognize preimages, open referenda, votes and inner dispatch outcomes. Repeat the [finalized extrinsic inspection](../operations.md#inspect-a-finalized-governance-extrinsic) on the deployment node for the submission recovery window. The existing retention-track sample covers an inline submission, decision deposit, proxied vote and fee payer. On a runtime upgrade, recheck the relevant call encodings, storage layouts, origins, proxy permissions, and reconciliation reads. Block signing for the affected flow if those requirements cannot be established. Continue reconciling pending attempts where evidence is available.

The upstream Asset Hub kill-switch work describes the Collectives fast tracks and bot proxy as follow-up work. Enable the planned Pause flow only after read-only checks establish support on the intended deployed runtimes. Take track IDs, calls and proxy permissions from verified runtime behavior. [Asset Hub kill-switch proposal](https://github.com/polkadot-fellows/runtimes/pull/1344) · [Fellowship fast-track discussion](https://github.com/polkadot-fellows/runtimes/issues/1338)

## 2. Implement the verified target adapter

1. Implement `GovernanceTarget.inspect` for the verified runtime. Resolve the owner’s proposal ID and validated settings to the exact call, track, encoded origin, execution destination and enactment policy. Connect the [pinned Fellowship referendum and preimage reader](../operations.md#inspect-ongoing-fellowship-referenda) at best and finality. Verify the Pause runtime’s minimum voter rank and deposit rules, then use the selected-poll reader at both hashes. Its current policy covers the deployed Collectives 2.7.0 tracks. Report whether the view is still current while the delegate prepares and signs.
2. Implement the target’s preparation and broadcast methods. Force the verified immediate proxy type, use the dedicated delegate key, check funds for each payer and prepare a mortal transaction with an explicit nonce. Verify inline and lookup representations against the deployed codecs.
3. Use the [finalized-history reader](../../src/governance/history.ts) for recovery. Its vote receipt decoder has confirmed the recorded Collectives 2.7.0 proxy vote. Verify that decoder against the deployed Pause runtime and implement preimage and submission receipts from its events. Establish how to verify any required decision deposit.
4. Register the adapter with the core service once the runtime checks pass. Repeat read-only prerequisite checks on the deployment node and exercise the adapter with deterministic or recorded inputs. A monitoring dry run ends at eligibility.

The [dispatcher](../../src/core/governance-dispatcher.ts) owns selection, signing eligibility and recovery. The [governance fixtures](../../tests/governance) cover lookup, poll decisions and receipt classification. The [core signing fixtures](../../tests/core/pause-plans.test.ts) cover stale evidence, lost replies and finalized dispatch failures.

## Acceptance

Verify the deployed calls, origins, payers, proxy permissions, lookup completeness and event decoding for the configured target. Confirm that an incompatible runtime prevents signing. The [service restart test](../../tests/integration/chain.test.ts) covers late finalized settlement across an offline fork and continued notification delivery. [Deployment and upgrades](../operations.md#deployment-and-upgrades)
