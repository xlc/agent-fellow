# agent-fellow

`agent-fellow` is a self-hosted proof of concept that evaluates invariants at the latest best block. It can deliver configured alerts before finality and sends corrections when a fork orphans a block that triggered an alert. Owners can [watch status, inspect checks and incidents, run scheduled checks, and manage acknowledgments](docs/operations.md#observe-and-control-the-agent-in-chat) in Slack, Telegram, and encrypted Matrix rooms. Custom scripts can also deliver alerts and corrections. Live Fellowship Pause proposals and votes are blocked pending deployed Pause tracks, a restricted proxy, and a verified adapter. [Pause prerequisites](docs/operations.md#fellowship-pause-support)

The [check catalog](docs/writing-invariants.md#polkadot-checks) covers Polkadot Relay, Asset Hub, People, Coretime and Collectives. Choose the checks for each chain. Optional [transfer and balance detectors](docs/operations.md#choose-a-detector) record findings in shadow mode unless routed to chat. Use [Asset Hub issuance](docs/operations.md#issuance-and-migration-checks) for diagnostics while its discrepancy is under review.

## Self-host with Docker Compose

Use an AMD64 or ARM64 Linux host with Docker Engine, Compose 2.30 or newer, and enough RAM and disk for five full nodes and their monitors. A cold sync can exhaust memory during Asset Hub import. If you already operate synchronized full nodes, follow the [existing RPC setup](docs/operations.md#use-existing-full-nodes) to reuse them. [Capacity and troubleshooting](docs/operations.md#deployment-verification)

**1. Start the stack.** Create a deployment directory and download the Compose file with `curl`. Docker pulls the published image, which includes the five-chain monitoring configuration. Chat delivery and governance signing are disabled by default.

```sh
mkdir agent-fellow &&
  cd agent-fellow &&
  curl -fL -o compose.yaml https://raw.githubusercontent.com/xlc/agent-fellow/master/compose.yaml &&
  docker compose run --rm --no-deps -T agent-fellow check --local &&
  docker compose up -d
```

**2. Watch the first sync.** Compose waits for Polkadot Relay, Asset Hub, People, Coretime, and Collectives to become healthy before starting Agent Fellow. While `up` is waiting, use a second terminal in the same directory.

```sh
docker compose ps -a
docker compose logs -f polkadot asset-hub-polkadot
```

**3. Verify the monitor.** Once `agent-fellow` is running, wait for committed checkpoints and check results. It may need more than one invocation while the first snapshots load.

```sh
docker compose exec -T agent-fellow bun --no-env-file scripts/operator-container.ts status --wait
docker compose logs --tail=100 agent-fellow
```

Run the status command again to confirm checkpoint heights advance. To stop the stack and keep the databases, run `docker compose stop`. Restart with `docker compose up -d`, which checks for a newer image by default. [Configure chat and checks](docs/operations.md#configuration-surface) · [Back up and upgrade](docs/operations.md#deployment-and-upgrades) · [Published image](https://github.com/users/xlc/packages/container/package/agent-fellow)

## Documentation

| Document | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, state replication, atomic commits, result delivery, and governance |
| [Writing invariants](docs/writing-invariants.md) | The reactive SDK, incremental operators, runtime profiles, and migration handling |
| [Pallet inventory](docs/invariant-coverage-inventory.md) | Reference metadata, finalized runtime pins and outstanding coverage by chain |
| [Operations](docs/operations.md) | Existing nodes, health checks, configuration, backups, and upgrades |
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

Run `bun run format` to apply Biome fixes. Keep the root `config.ts`, `.env.agent-fellow`, and `data/` local. [Compose configuration](config.compose.example.ts) · [Custom rules example](config.example.ts) · [Ignore rules](.gitignore)

### Monitoring dry run

Run the fork scenarios locally.

```sh
bun test tests/integration/chain.test.ts
```

The CLI runs against local Chopsticks storage. The fixture checks a provisional alert, a blocked Pause rule, a fork correction and restart from the same databases. Run `bun test tests/integration` for all integration scenarios. [Fork simulation](docs/operations.md#fork-simulation) · [Unsigned export with a fixture adapter](docs/operations.md#export-unsigned-governance-transactions)
