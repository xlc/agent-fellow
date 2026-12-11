# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, and setting host-specific budgets are outside this plan’s scope.

## Remaining work

### Bundled deployment verification

Run the bundled quickstart against the live Polkadot network in an isolated Compose project with fresh relay and Asset Hub volumes. Confirm both nodes reach readiness before the monitor starts. Record the first committed checkpoint and check outcomes on the deployed runtime. Restart the stack with the same volumes and confirm that the checkpoint advances. [Operator quickstart](operations.md#operator-quickstart)

### Invariant generation

Add the remaining checks and runtime coverage across the five runtimes, starting with exact reads and incremental counts. Then add keyed joins and measure the graph and hash checks. [Invariant check implementation plan](invariant-generation-plan.md)

## Blocked

### Live Fellowship Pause adapter

Requires deployed and verified Collectives Pause tracks and a restricted proxy, plus an Asset Hub runtime that accepts the enacted Pause call. [Live adapter prerequisites and acceptance](implementation/08-governance.md#blocked-live-pause-adapter)

## Verification and performance acceptance

- **Invariant generation.** Compare incremental results with a full calculation and verify recovery and runtime coverage. [Catalog acceptance](invariant-generation-plan.md#storage-and-acceptance)
