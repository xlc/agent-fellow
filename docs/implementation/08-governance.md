# 08. Fellowship Pause proposals and voting

Use the core to find or submit an owner-configured Pause referendum and cast the configured Fellowship vote through a restricted proxy. The monitored chain supplies the accounting evidence. The governance chain receives the proposal and vote. A cross-chain Pause call also has an execution destination whose runtime and accepted origin must be verified.

## Ownership and handoffs

- Use the [V1 governance modules](../v1-implementation-plan.md#core-governance-and-notifications). `proposals.ts` validates settings and builds the approved call and preimage. `referenda.ts` matches referenda and reads poll and vote state. `executor.ts` sequences operations and reconciles submissions. `signer.ts` loads the delegate key and owns nonce and signing work.
- Use the [owner configuration](../operations.md#configuration-surface), the [core action and attempt records](07-core-incidents-and-scripts.md#plans-attempts-and-delivery), and `PinnedBlock` and `StorageCodecs` for runtime and codec inputs. Core owns eligibility, attempt commits, retries, and reporting. Pass the executor an eligibility check, the action repository contract, and a governance client so the full flow can run with fixtures before monitor integration. Use the core database and short synchronous transactions.

## 1. Establish runtime support

The [finalized Polkadot samples](../operations.md#fellowship-pause-support) establish the current prerequisite failure. Repeat the following checks against a deployment that includes the proposed track and destination pallet before enabling signing.

- Verify the configured governance genesis against the node. At a pinned finalized block, record the block hash, runtime code and metadata identities, and runtime versions used by the supported flow. Verify the exact Fellowship pallet instances, Pause track and enactment origin, submitter and voter eligibility, and the permitted Pause call and enactment timing. For XCM, also verify the execution destination, its runtime and call encoding, and that it accepts the enacted origin. Record the destination metadata and origin requirements used by the approved builder.
- Verify the proxied Fellowship account, delegate, and exact immediate proxy type on chain. Force that type when constructing the proxy call. Check the filter with allowed and denied calls and verify that the delegate has only the intended delegation for that account. Check which account pays fees and which holds each deposit. Identify the actual preimage representation and requirements, including whether a separate decision-deposit call is needed even if its amount is zero.
- Record the storage and events needed to recognize preimages, open referenda, votes and inner dispatch outcomes. Verify access to finalized extrinsics by hash or block body, events and historical metadata for the submission recovery window. On a runtime upgrade, recheck the relevant call encodings, storage layouts, origins, proxy permissions, and reconciliation reads. Block signing for the affected flow if those requirements cannot be established. Continue reconciling pending attempts where evidence is available.

The upstream Asset Hub kill-switch work describes the Collectives fast tracks and bot proxy as follow-up work. Enable the planned Pause flow only after read-only checks establish support on the intended deployed runtimes. Take track IDs, calls and proxy permissions from verified runtime behavior. [Asset Hub kill-switch proposal](https://github.com/polkadot-fellows/runtimes/pull/1344) · [Fellowship fast-track discussion](https://github.com/polkadot-fellows/runtimes/issues/1338)

## 2. Resolve the action

1. Resolve `proposal.id` and its typed, validated settings to an implemented Pause builder for the verified flow. Fix the allowed destination, operation, arguments and enactment policy from the owner settings and runtime support. Ignore check messages, script output and arbitrary encoded calls when constructing transactions.
2. Supply `selectReferendum()` with the approved call, track, encoded origin, enactment policy and complete paged ongoing referendum views pinned to best and finality. Verify the runtime adapter decodes inline and lookup calls into those views.
3. Serialize lookup through resolution of any submission for this signer and repeat the lookup after any preimage step. Use the selection’s reuse, wait, blocked or prepare-proposal decision in the executor.

4. Use the approved inline encoding where supported. Otherwise reuse a matching preimage present at both best and finality. Wait if they disagree. An automated preimage write requires proposal permission and a verified restricted proxy that covers that call. Report an operator prerequisite if the preimage must be supplied separately. Report any separate decision-deposit requirement for operator handling and check the actual poll state before voting.
5. Vote only if configured and allowed, using the verified Fellowship voting call for the proxied account. Recheck the exact referendum and its votability before signing. Compare the account's vote at best and finality. Wait if it differs, record an identical vote as satisfied, and surface an opposite vote for review. Once a referendum has been selected and recorded for the action, report a closed or replaced poll and end that action. Preserve completed steps under the same incident and configured action identity.

## 3. Authorize and submit each step

1. Claim live work durably before external I/O. Load the dedicated delegate key only in the core and keep the primary Fellowship key offline from the service. Serialize live work by governance genesis and delegate account. Hold that slot while a submission is unresolved, including across restart. Prepare a mortal transaction with an explicit nonce. Check the fee and deposit payers' available funds and report any funding shortfall.
2. Before signing each preimage, proposal or vote, ask the core to revalidate the active monitor session and the committed best-head observation, check revision, and original observation age. A short same-branch delay within the monitor’s buffer and freshness limit is acceptable. Require a current, supported, evaluated accounting violation that still matches the owner rule and the specific target and operation permissions. Revalidate after nonce waits. Dry-run records the planned action or prerequisite using read-only calls without loading the signing key or consuming a live action.
3. After signing, commit the immutable attempt evidence before the first submission call. Store the source observation ID, operation and target identity, genesis, delegate and proxied account, nonce, extrinsic hash, mortality bounds, a finalized checkpoint from before broadcast, and the applicable runtime identity. Recheck the core gate and governance preparation after asynchronous signing and the commit, immediately before handing the bytes to the RPC. Cancel locally if the gate closed or the preparation is stale. A crash after the commit leaves a possibly submitted attempt.
4. Treat pool acceptance and best-block inclusion as provisional. Match the exact extrinsic in the finalized block and decode its events in the extrinsic's phase with the runtime that executed that block. Require outer dispatch success, the expected successful inner proxy dispatch, and operation-specific evidence for the exact preimage, submitted referendum ID or vote. Persist the finalized receipt. Proposal and vote receipts describe those operations. Referendum approval, enactment and the destination Pause are separate chain outcomes.

## 4. Recover before retrying

Run the same reconciliation on timeout, disconnect, restart and best-chain reorg. Use the attempt's original chain and target even if current configuration or eligibility has changed. Record settlement by attempt ID through unit 07 so late results cannot reactivate a superseded action.

| Evidence | Decision |
| --- | --- |
| Finalized inclusion with matching inner success and operation evidence | Record completion and the finalized reference. A later step needs fresh authorization. |
| Finalized inclusion with outer or inner failure | Record the dispatch failure. Retry only a classified retryable error after refreshing chain state and eligibility. |
| Best-block inclusion or an unknown outcome while the transaction can still land | Keep the attempt pending and reconcile. |
| Finalized height rules out inclusion of the mortal transaction in any future block, and complete canonical history from the saved checkpoint proves absence | Close the attempt as expired. Re-read the target state and retry only if the action remains eligible and the step is still needed. |
| Missing history or conflicting evidence | Persist an unresolved outcome, keep the signing lane blocked and surface the reason for operator review. |

Use finalized nonce and target state to help reconcile intent. A nonce change can result from another transaction. A missing preimage, referendum, or vote can follow an earlier successful operation. Require finalized transaction evidence or proven expiry to release uncertainty about the submitted transaction. If the desired effect is already visible in finalized state, avoid repeating it while settlement continues. A source reorg or superseding result cancels work that has yet to reach the RPC. Already submitted work is reconciled, with each later step subject to the current core gate.

## Acceptance

- **Runtime gate.** Use read-only checks on the intended deployments and deterministic inputs for local decisions. Record the identities and capabilities above. Verify the exact track and origin, submit and vote authorization, fee and deposit payers, and positive and negative proxy filters. Include a missing track or incompatible runtime and confirm an owner-visible block before signing.
- **Governance flow.** Use deterministic client responses to exercise equivalent referendum reuse, vote-only with and without a match, preimage selection, duplicate actions, ambiguous matches, and closed polls or conflicting votes. Feed recorded or synthetic receipts to the reconciliation logic for outer and inner success or failure. V1 assumes transaction submission works.
- **Eligibility.** Exercise dry-run, independent proposal and vote permissions, stale and orphaned observations, and a superseding result between stages. End the dry run at the eligibility decision. Verify that a late finalized receipt cannot start a follow-up step from superseded evidence.
- **Recovery.** Reopen the file-backed core database after failures before the possibly-submitted commit, after that commit but before RPC, and after broadcast but before receipt persistence. Test pool timeout, orphaned inclusion, finalized success or failure, expiry with a complete scan, and expiry with missing history. Assert that ambiguity blocks new submissions for the signer and a retry rechecks intent, target state and current eligibility.

Coordinate the eligibility fixtures and monitoring dry run with [unit 10](10-integration-and-operations.md#acceptance). See [core behavior](../architecture.md#core-behavior) and [deployment and upgrades](../operations.md#deployment-and-upgrades).
