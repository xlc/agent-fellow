# 07. Core supervision, incidents, actions, and scripts

## Plans, attempts, and delivery

Connect the [governance executor](08-governance.md) to the core service once its runtime adapter is available. The [governance attempt repository](../../src/core/governance-attempts.ts) already reserves the signer, persists signed evidence and settles the original attempt. The [Pause gate](../../src/core/pause-plans.ts) checks current evidence, records dry-run decisions and reports unsupported live targets through the read-only state inspector.

1. Start and stop the dispatcher with `startService()`. Open a read-only connection for each configured governance target and verify its genesis. Keep monitoring and notification delivery running while a target is unavailable.
2. Pass the live monitor session, captured evidence ID and check revision to the gate for each signing step. Recheck after asynchronous preparation and signing. Submit only a still-eligible operation against the same target. Keep a short same-branch delay within the original freshness budget.
3. Recover potentially submitted attempts against their original chain and target before releasing the signer or starting an equivalent operation. Persist finalized receipts after supersession. A follow-up requires fresh eligibility.
4. Exercise the assembled dispatcher through restart, stale evidence, a fork during signing and a late finalized receipt. Use deterministic governance responses and assert that alerts continue while a submission is unresolved. A dry run ends at the eligibility decision.

The [script integration tests](../../tests/integration/scripts.test.ts) verify fork handling during a run, source loss during historical classification, independent delivery on another chain, and correction to the original destination after an offline fork. [Core behavior](../architecture.md#core-behavior)
