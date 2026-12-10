# agent-fellow

`agent-fellow` is a planned self-hosted service for monitoring finalized blockchain state and responding to invariant violations. Owners can configure notifications and Fellowship Pause-track proposals and votes through a restricted proxy.

V1 uses Bun and TypeScript, PAPI for chain access and SCALE codecs, MobX for incremental computation, and SQLite through Drizzle for persistence. Each monitored chain has a dedicated subprocess that maintains a complete replica of main and child storage. Checks use runtime-specific layouts and can defer during migrations. The core service records incidents and revalidates result freshness before authorizing governance actions.

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The proposed reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Operations](docs/operations.md) | Startup, recovery, configuration, and deployment requirements |
| [V1 implementation plan](docs/v1-implementation-plan.md) | Technology decisions, planned modules, implementation sequence, and acceptance criteria |
| [Contributor instructions](AGENTS.md) | Design constraints and verification expectations for contributors |

## Development

```sh
bun install --frozen-lockfile
bun run start --help
bun run check
bun run test
bun run format
```

The CLI currently exposes help and version. The first service milestone is a prototype covering complete state snapshots and diffs, SQLite BLOB transactions under Bun, and an incremental account-balance sum. See the [implementation sequence](docs/v1-implementation-plan.md#implementation-sequence).
