# agent-fellow V1 implementation plan

This plan tracks remaining V1 work, blockers, and acceptance criteria. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, and setting host-specific budgets are outside this plan’s scope.

## Pilot verification

### Outstanding event notifications

Measure representative shadow traffic and obtain the owner's threshold and review destination before enabling live transfer notices. [Pilot findings and remaining work](implementation/outstanding-event-notifications.md)

Collect a representative state-based calibration and holdout, then measure balance-change magnitude and burst detection in shadow mode before enabling a route. [Statistical outlier monitoring plan](statistical-outlier-monitor-plan.md)

## Blocked

### Live Fellowship Pause adapter

Requires deployed and verified Collectives Pause tracks and a restricted proxy, plus an Asset Hub runtime that accepts the enacted Pause call. [Live adapter prerequisites and acceptance](implementation/08-governance.md#blocked-live-pause-adapter)

## Verification and performance acceptance

- Compare incremental results with an independent full calculation on a pinned fixture. Cover valid state, violations, missing values and runtime defaults. Exercise relevant inserts, updates, deletes and phase transitions.
- Verify recovery around durable commits, including a replacement best head and a restart from the checkpoint.
- Verify RPC capabilities and storage layouts on the intended chain. Measure bootstrap time, memory and per-block evaluation cost on representative workloads before enabling continuous alerts.
- Run `bun run check` and `bun run test`. Run Chopsticks fixtures under Node.js and keep the monitor on Bun. [Invariant authoring guide](writing-invariants.md)
