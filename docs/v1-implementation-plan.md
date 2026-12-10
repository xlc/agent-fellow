# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

The repository provides service packaging, example configuration, and setup instructions. Operating deployments, configuring their provider accounts, and setting host-specific budgets are outside its scope. The investigation into the known Asset Hub issuance discrepancy is also outside scope.

## Remaining work

- [Known ongoing issues](implementation/05-runtime-and-invariants.md). Let owners acknowledge a specific known issue while keeping its observations visible.
- [Governance testing](implementation/08-governance.md). Exercise proposal and vote handling on existing Fellowship tracks in tests. Keep the Pause adapter as a TODO pending the upstream track and restricted proxy.

## Verification and performance acceptance

- Verify acknowledgment across restart and reorg. Preserve observations and corrections for alerts already delivered. [Known-issue acceptance](implementation/05-runtime-and-invariants.md#acceptance)
- Verify proposal and vote decisions, transaction preparation, and finalized receipt reconciliation against recorded evidence from existing tracks. Confirm that test tracks stay confined to fixtures and unsupported live targets cannot sign. [Governance acceptance](implementation/08-governance.md#acceptance)
