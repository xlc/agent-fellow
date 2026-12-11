# agent-fellow V1 implementation plan

This plan tracks V1 blockers and acceptance criteria. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, and setting host-specific budgets are outside this plan’s scope.

## Blocked

### Bundled deployment with fresh node volumes

The isolated relay reached readiness. Docker killed Asset Hub during warp-state import, and Compose exited with a failed dependency while the monitor was still in the `created` state. The remaining verification needs an environment that can complete the fresh-node import. Repeat the quickstart there, confirm both nodes become healthy before the monitor starts, and verify checkpoint advancement after restarting the bundled stack with the same volumes. [Deployment verification record](operations.md#deployment-verification)

### Live Fellowship Pause adapter

Requires deployed and verified Collectives Pause tracks and a restricted proxy, plus an Asset Hub runtime that accepts the enacted Pause call. [Live adapter prerequisites and acceptance](implementation/08-governance.md#blocked-live-pause-adapter)

## Verification and performance acceptance

- Compare incremental results with an independent full calculation on a pinned fixture. Cover valid state, violations, missing values and runtime defaults. Exercise relevant inserts, updates, deletes and phase transitions.
- Verify recovery around durable commits, including a replacement best head and a restart from the checkpoint.
- Verify RPC capabilities and storage layouts on the intended chain. Measure bootstrap time, memory and per-block evaluation cost on representative workloads before enabling continuous alerts.
- Run `bun run check` and `bun run test`. Run Chopsticks fixtures under Node.js and keep the monitor on Bun. [Invariant authoring guide](writing-invariants.md)
