# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Operating deployments, configuring their provider accounts, setting host-specific budgets, and investigating the known Asset Hub issuance discrepancy are outside this plan’s scope.

## Remaining work

- [Chat providers and known issues](implementation/05-runtime-and-invariants.md). Route alerts through multiple configured providers and let owners acknowledge a specific known issue in chat while keeping its observations visible.
- [Fellowship governance](implementation/08-governance.md). Exercise transaction preparation through a test-only target for existing Fellowship tracks. Add the live Pause adapter when the track and restricted proxy are deployed and verified.

## Verification and performance acceptance

- Verify delivery through multiple configured providers, chat commands, and owner acknowledgment across restart and reorg. [Chat and acknowledgment acceptance](implementation/05-runtime-and-invariants.md#acceptance)
- Verify transaction preparation against recorded Collectives evidence and keep the test target confined to fixtures. Verify the live Pause adapter against the deployed runtimes when available. [Governance acceptance](implementation/08-governance.md#acceptance)
