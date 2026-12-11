# agent-fellow

`agent-fellow` is a self-hosted proof of concept that evaluates invariants at the latest best block. It can deliver configured alerts before finality and sends corrections when a fork orphans a block that triggered an alert. Owners can check status and acknowledge known issues in Slack, Telegram, and encrypted Matrix rooms. Custom scripts can also deliver alerts and corrections. Live Fellowship Pause proposals and votes are blocked pending deployed Pause tracks, a restricted proxy, and a verified adapter. [Pause prerequisites](docs/implementation/08-governance.md#blocked-live-pause-adapter)

The service runs on Bun and TypeScript. Each monitored chain gets a subprocess that uses PAPI for full-node access, MobX for incremental checks, and SQLite through Drizzle for its checkpoint and undo history. The monitor follows best-head updates, uses the storage-change feed for large maps, and reconciles watched values at a pinned block after gaps. Checks verify runtime layouts and can defer during migrations. The core records incidents and delivery attempts in a separate database.

The check catalog covers Polkadot Relay, Asset Hub, People, Coretime, and Collectives. Choose which checks run in the configuration for each chain. Use Asset Hub's total-issuance comparison for diagnostics while its accounting discrepancy is being reconciled. [Check catalog](docs/writing-invariants.md#polkadot-checks) · [Issuance and migration checks](docs/operations.md#issuance-and-migration-checks)

## Quickstart

With Docker and Compose 2.30 or newer, copy the starter config from a fresh checkout and start Asset Hub monitoring.

```sh
cp -n config.compose.example.ts config.ts
docker compose up -d
docker compose ps -a
```

Compose uses the checked-in `compose.override.yaml` to start the bundled Polkadot relay and Asset Hub nodes. The monitor waits for both nodes to become healthy. The starter runs `total-issuance`, `migration-health`, and `migration-progress` on Asset Hub with governance signing disabled. Verification of the bundled stack from empty node volumes is pending after Asset Hub ran out of memory during its initial import. [Deployment verification](docs/operations.md#deployment-verification)

With Bun installed, `bun run operator setup` guides you through bundled or existing nodes and optional chat delivery. After setup, `bun run operator status` reports container state and committed monitor results. [Setup and status commands](docs/operations.md#operator-quickstart)

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Operations](docs/operations.md) | Startup, recovery, configuration, and deployment requirements |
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

The production CLI starts a monitor on a local WebSocket endpoint backed by Node-hosted Chopsticks storage overlays. A fixture accounting check observes a violation on the selected best block and delivers a provisional alert to a local executable before finality. The core records the matching Pause rule as blocked because the CLI has no verified target adapter. Switching to a healthy sibling produces a correction referencing the original delivery. The test then restarts the monitor and core using the same temporary databases. Run `bun test tests/integration` for the full integration suite. With a verified governance adapter, `dryRun: true` prints unsigned transactions for external signing. [Operations guide](docs/operations.md#export-unsigned-governance-transactions)

## Full nodes

```sh
docker compose -f deploy/compose.yaml up -d asset-hub-polkadot
```

This starts Asset Hub and its shared Polkadot relay node. The monitor can connect over the private Docker network. See [running the full nodes](docs/operations.md#running-the-full-nodes) for access and readiness.
