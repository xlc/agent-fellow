# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Operating deployments, configuring their provider accounts, setting host-specific budgets, and investigating the known Asset Hub issuance discrepancy are outside this plan’s scope.

## Remaining work

- [Fellowship governance](implementation/08-governance.md). Exercise transaction preparation through a test-only target for existing Fellowship tracks. Add the live Pause adapter when the track and restricted proxy are deployed and verified.

## Verification and performance acceptance

- Verify transaction preparation against recorded Collectives evidence and keep the test target confined to fixtures. Verify the live Pause adapter against the deployed runtimes when available. [Governance acceptance](implementation/08-governance.md#acceptance)
