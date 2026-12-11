# agent-fellow

`agent-fellow` is a self-hosted proof of concept for monitoring the latest best block and responding to invariant violations. It sends alerts as soon as a check completes and records when a fork orphans the block where a violation was observed. Owners can check status and acknowledge known issues in Slack, Telegram, and encrypted Matrix rooms. Custom scripts can also deliver alerts and corrections. Live Fellowship Pause proposals and votes depend on deployed Pause tracks, a restricted proxy, and a verified adapter. [Pause prerequisites](docs/implementation/08-governance.md#blocked-live-pause-adapter)

V1 uses Bun and TypeScript, PAPI for full-node chain access, MobX for incremental computation, and SQLite through Drizzle for persistence. The live monitor follows best-head updates and consumes a storage-change feed for large maps. It caches the keys and prefixes declared by its invariants and keeps undo history back to the finalized block. Checks use runtime-specific layouts and can defer during migrations. The core records incidents and delivery attempts in its own SQLite database. The shared total-issuance check compares reported native DOT issuance with summed account balances using a configured tolerance on the relay chain, Asset Hub, People, Coretime, and Collectives.

## Quickstart

With Docker and Compose 2.30 or newer, copy the starter config from a fresh checkout and start Asset Hub monitoring.

```sh
cp -n config.compose.example.ts config.ts
docker compose up -d
```

Compose starts the Polkadot relay and Asset Hub nodes and waits for them to synchronize before starting the monitor. Chat is optional and the starter configuration leaves governance signing disabled. With Bun installed, `bun run operator setup` guides you through bundled or existing nodes and optional chat delivery. [Setup and status commands](docs/operations.md#operator-quickstart)

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Operations](docs/operations.md) | Startup, recovery, configuration, and deployment requirements |
| [V1 implementation plan](docs/v1-implementation-plan.md) | Remaining work, blockers, and acceptance criteria |
| [Invariant check implementation plan](docs/invariant-generation-plan.md) | Remaining Polkadot check coverage by pallet and runtime |
| [Contributor instructions](AGENTS.md) | Design constraints and verification expectations for contributors |

## Development

```sh
bun install --frozen-lockfile
bun run generate:storage
bun run start --help
bun run check
bun run test
bun run format
```

### Monitoring dry run

With Bun 1.4.4 and Node.js 26.12.1 installed, run the fork scenario locally.

```sh
bun test tests/integration/chain.test.ts
```

The production CLI starts a monitor on a local WebSocket endpoint backed by Node-hosted Chopsticks storage overlays. A fixture accounting check observes a violation on the selected best block and delivers a provisional alert to a local executable before finality. The core records the matching Pause rule as blocked because the CLI has no verified target adapter. Switching to a healthy sibling produces a correction referencing the original delivery. The test then restarts the monitor and core using the same temporary databases. Run `bun test tests/integration` for the full integration suite. With a verified governance adapter, `dryRun: true` prints unsigned transactions for external signing. [Operations guide](docs/operations.md#export-unsigned-governance-transactions)

## Full nodes

```sh
docker compose -f deploy/compose.yaml up -d asset-hub-polkadot
```

This starts Asset Hub and its shared Polkadot relay node. The monitor can connect over the private Docker network. See [running the full nodes](docs/operations.md#running-the-full-nodes) for access and readiness.
