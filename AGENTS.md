# Contributor instructions for agent-fellow

## Proof-of-concept stage

This project is currently a proof of concept (PoC). Breaking changes are encouraged when they simplify the implementation or improve the design. Backward-compatibility code for earlier versions of this project is forbidden, including shims, adapters, and legacy fallback paths. Update affected callers, tests, and documentation to use the new contract directly.

## Design references

- Use the [architecture](docs/architecture.md) for process ownership, state transitions, persistence, and governance.
- Use [Writing invariants](docs/writing-invariants.md) for storage dependencies, incremental operators, runtime profiles, and migrations.
- Use [Operations](docs/operations.md) for synchronization, configuration, and recovery behavior.
- Use the [V1 implementation plan](docs/v1-implementation-plan.md) for planned module boundaries, implementation order, and acceptance criteria. Its interfaces and file paths describe the intended implementation.

## Implementation constraints

- Use Bun and strict TypeScript for the service. Use PAPI for chain access and SCALE codecs, MobX for synchronous derived computations, and Drizzle with `bun:sqlite` for persistence. Keep core and monitor migrations separate.
- Use Biome for two-space indentation, semicolon-free formatting, and import sorting. Run `bun run format` to apply fixes.
- Keep one monitor subprocess and one state-transition writer per chain. Use the genesis hash as chain identity. Evaluate the latest best block and deliver alerts promptly. Use finality as the rollback boundary. Reconcile declared keys and prefixes at a single block hash. Use the full node's storage-change feed and recovery reads, and Chopsticks for simulated state.
- Resolve runtime and migration branches before affected decoding. Settle incremental operators before evaluating checks. Keep settlement and SQLite transactions synchronous.
- Commit raw state, best-head checkpoint, undo history, migration observations, and result outbox together before sending results. Preserve violation alerts and their block hashes when a fork orphans the source block. Record the fork and evaluate the replacement best head. Rebuild in-memory state from the durable checkpoint if transition processing or its commit leaves state inconsistent.
- Keep runtime compatibility explicit. Preserve evaluated, deferred, unsupported, and execution-error outcomes. Only a current, supported, evaluated violation can authorize an accounting-triggered Pause action.
- Keep signing and rule evaluation in the core. Construct transactions from owner configuration, revalidate eligibility before signing, and reconcile uncertain submissions before retrying. Keep the primary Fellowship key outside the service and exclude signing secrets from script environments.

## Verification

- Prefer `toMatchSnapshot` for stable unit-test outputs and error snapshots for stable diagnostics. Keep direct assertions for values computed by independent checks, and avoid substring or regex matching of diagnostic text.
- Follow the [V1 acceptance criteria](docs/v1-implementation-plan.md#verification-and-performance-acceptance) for the behavior being changed. Compare incremental output with an independent full calculation and exercise recovery around durable commits.
- Verify RPC capabilities and runtime compatibility against the intended chain before documenting support. Measure capacity on representative workloads before publishing performance budgets.
- Run `bun run check` for Biome and TypeScript checks and `bun run test` for tests. Run Chopsticks integration fixtures under Node.js while keeping the monitor on Bun.
