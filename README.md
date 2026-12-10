# agent-fellow

`agent-fellow` is a planned self-hosted service for monitoring the latest best block and responding to invariant violations. It sends alerts as soon as a check completes and records when a fork orphans the block where a violation was observed. Owners can configure notifications and Fellowship Pause-track proposals and votes through a restricted proxy.

V1 uses Bun and TypeScript, PAPI for full-node chain access, MobX for incremental computation, and SQLite through Drizzle for persistence. The live monitor follows best-head updates and consumes a storage-change feed for large maps. It caches the keys and prefixes declared by its invariants and keeps undo history back to the finalized block. Checks use runtime-specific layouts and can defer during migrations. The planned core service records incidents and revalidates result freshness before authorizing governance actions.

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The proposed reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Operations](docs/operations.md) | Startup, recovery, configuration, and deployment requirements |
| [V1 implementation plan](docs/v1-implementation-plan.md) | Remaining work, implementation sequence, and acceptance criteria |
| [Contributor instructions](AGENTS.md) | Design constraints and verification expectations for contributors |

## Development

```sh
bun install --frozen-lockfile
bun run start --help
bun run check
bun run test
bun run format
```

## Full nodes

```sh
docker compose -f deploy/compose.yaml up -d asset-hub-polkadot
```

This starts Asset Hub and its shared Polkadot relay node. The monitor can connect over the private Docker network. See [running the full nodes](docs/operations.md#running-the-full-nodes) for access, readiness, and benchmark results.
