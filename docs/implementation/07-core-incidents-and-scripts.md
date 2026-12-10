# 07. Core supervision, incidents, actions, and scripts

## Plans, attempts, and delivery

Supply the deployment-specific [governance adapter](08-governance.md) once the required governance track, restricted proxy and destination call are available. Verify the connection’s genesis, pinned reads and access to finalized history on the deployment node.

The [core dispatcher](../../src/core/governance-dispatcher.ts) runs one bounded worker per verified target. It reconciles the original signed attempt after restart even while the source is ineligible. The [service restart fixture](../../tests/integration/chain.test.ts) withholds a receipt, delivers the offline fork correction, then settles the original proposal without a further signature. The [signing tests](../../tests/core/pause-plans.test.ts) exercise changes to source and target during signing. Dry runs end at eligibility and unsupported live targets retain an inspectable decision.

The [script integration tests](../../tests/integration/scripts.test.ts) verify fork handling during a run, source loss during historical classification, independent delivery on another chain, and correction to the original destination after an offline fork. [Core behavior](../architecture.md#core-behavior)
