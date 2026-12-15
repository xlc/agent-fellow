# agent-fellow

`agent-fellow` is a self-hosted proof of concept that evaluates invariants at the latest best block. It can deliver configured alerts before finality and sends corrections when a fork orphans a block that triggered an alert. Owners can check status and acknowledge known issues in Slack, Telegram, and encrypted Matrix rooms. Custom scripts can also deliver alerts and corrections. Live Fellowship Pause proposals and votes are blocked pending deployed Pause tracks, a restricted proxy, and a verified adapter. [Pause prerequisites](docs/operations.md#fellowship-pause-support)

The [check catalog](docs/writing-invariants.md#polkadot-checks) covers Polkadot Relay, Asset Hub, People, Coretime and Collectives. Choose the checks for each chain. Optional [transfer and balance detectors](docs/operations.md#choose-a-detector) record findings in shadow mode unless routed to chat. Use [Asset Hub issuance](docs/operations.md#issuance-and-migration-checks) for diagnostics while its discrepancy is under review.

## Quickstart

With Docker and Compose 2.30 or newer, copy the starter config from a fresh checkout and start Asset Hub monitoring.

```sh
cp -n config.compose.example.ts config.ts
docker compose up -d
docker compose ps -a
```

Compose uses the checked-in `compose.override.yaml` to start the bundled Polkadot relay and Asset Hub nodes. The monitor waits for both nodes to become healthy. The starter runs account consumer reference, issuance, and migration checks on Asset Hub with governance signing disabled. Asset Hub's initial warp-state import can require substantial memory. [Deployment observations](docs/operations.md#deployment-verification) · [Run full nodes separately](docs/operations.md#running-the-full-nodes)

With Bun installed, `bun run operator setup` guides you through bundled or existing nodes and optional chat delivery. After setup, `bun run operator status` reports container state and committed monitor results. [Setup and status commands](docs/operations.md#operator-quickstart)

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Pallet inventory](docs/invariant-coverage-inventory.md) | Reference metadata, finalized runtime pins and outstanding coverage by chain |
| [Operations](docs/operations.md) | Startup, recovery, configuration, and deployment requirements |
| [Known issues](docs/known-issues/README.md) | Dated on-chain findings and disclosure guidance |
| [V1 implementation plan](docs/v1-implementation-plan.md) | Remaining work, blockers, and acceptance criteria |
| [Contributor instructions](AGENTS.md) | Design constraints and verification expectations for contributors |

## Development

CI uses Bun 1.4.4 and Node.js 26.12.1. Bun runs the service and test runner, and Node.js runs the Chopsticks fixture subprocesses. Generate the PAPI descriptors from the checked-in metadata before running the checks and tests. [CI workflow](.github/workflows/ci.yml)

```sh
bun install --frozen-lockfile
bun run generate:storage
bun run check
bun run test
```

Run `bun run format` to apply Biome fixes. Keep the root `config.ts`, `.env.agent-fellow`, and `data/` local. The checked-in examples show how to configure a Compose deployment or a multi-chain monitor. [Compose starter](config.compose.example.ts) · [Multi-chain example](config.example.ts) · [Ignore rules](.gitignore)

### Monitoring dry run

Run the fork scenarios locally.

```sh
bun test tests/integration/chain.test.ts
```

The CLI runs against local Chopsticks storage. The fixture checks a provisional alert, a blocked Pause rule, a fork correction and restart from the same databases. Run `bun test tests/integration` for all integration scenarios. [Fork simulation](docs/operations.md#fork-simulation) · [Unsigned export with a fixture adapter](docs/operations.md#export-unsigned-governance-transactions)
