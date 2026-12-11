# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, and setting host-specific budgets are outside this plan’s scope.

## Remaining work

### Invariant generation

Add the remaining checks and runtime coverage across the five runtimes, starting with exact reads and incremental counts. Then add keyed joins and measure the graph and hash checks. [Invariant check implementation plan](invariant-generation-plan.md)

## Blocked

### Bundled deployment with fresh node volumes

The isolated relay reached readiness. Docker killed Asset Hub during warp-state import, and Compose exited with a failed dependency while the monitor was still in the `created` state. The remaining verification needs an environment that can complete the fresh-node import. Repeat the quickstart there, confirm both nodes become healthy before the monitor starts, and verify checkpoint advancement after restarting the bundled stack with the same volumes. [Deployment verification record](operations.md#deployment-verification)

### Live Fellowship Pause adapter

Requires deployed and verified Collectives Pause tracks and a restricted proxy, plus an Asset Hub runtime that accepts the enacted Pause call. [Live adapter prerequisites and acceptance](implementation/08-governance.md#blocked-live-pause-adapter)

## Verification and performance acceptance

- **Invariant generation.** Compare incremental results with a full calculation and verify recovery and runtime coverage. [Catalog acceptance](invariant-generation-plan.md#storage-and-acceptance)
