# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, setting host-specific budgets, and investigating the known Asset Hub issuance discrepancy are outside this plan’s scope.

## Remaining work

Start with the Compose quickstart, startup checks, and operator status. Build the guided setup command on the same deployment path, then add runtime upgrade preflight. Chat log forwarding and governance fixture work can proceed independently.

### Operator quickstart

Ship a minimal, editable Compose configuration for Polkadot Asset Hub monitoring. An operator with Docker and Compose can copy the starter config, edit it if needed, and run one documented `docker compose up` command. The bundled-node option starts the monitor, Asset Hub node, and its relay dependency. The existing-node option starts the monitor against an operator-supplied RPC endpoint. Use persistent storage for the node and monitor data. Enable local monitoring and leave governance signing off by default. Chat is optional. Operators who enable chat supply the destination and named credential environment variables through the same deployment configuration. [Current Compose deployment](operations.md#run-the-service)

Use the same startup checks for hand-written and generated configuration. Check that the configuration is valid, its mounted files are readable, and the state directory is writable. From the service network, verify RPC connectivity, expected genesis hash, and the capabilities the configured watches require. For bundled nodes, wait for node readiness before starting monitor initialization and show synchronization progress separately. Report a failed check with the affected setting and a concrete recovery step.

### Guided operator setup

Provide an interactive `agent-fellow setup` command in the operator release that drives Compose from the host. Check Docker and Compose, ask whether to start a bundled node or use an existing RPC endpoint, and offer optional chat delivery. Default to the starter chain and checks. Ask only for values required by the selected options. Keep credentials in the deployment environment and write only their variable names to the generated config.

Summarize the chosen deployment, save the same config used by the Compose quickstart, and start the stack when the operator chooses Start. Reuse existing config and persistent volumes when the operator reruns setup. If a node is still syncing, report the current stage and show how to resume checking it. Once the monitor has committed its first result, show the selected chain, result status, and commands to check status, follow logs, and stop the stack. The direct Compose path supports unattended deployment from a prepared configuration.

### Operator status

Extend `scripts/inspect-state.ts` with a read-only service summary. Read the core and selected monitor databases by genesis hash. Show the applied best block, finalized boundary, recent synchronization gaps, and latest surviving outcome per configured check revision with its age. Show pending and uncertain notifications with their original provider, destination, and delivery ID. Provide human-readable and machine-readable output.

Read a snapshot of each database and record the checkpoint used for the comparison. Report missing or stale results and monitor results awaiting core ingestion explicitly. A stored checkpoint establishes local progress. RPC tip lag and process liveness require separate evidence. [Current operating procedure](operations.md#check-service-and-monitor-health)

Use the same status summary in the setup command. Distinguish a running container, a syncing node, a monitor building its initial snapshot, and a monitor that has committed results. Display deferred, unsupported, and execution-error outcomes separately from evaluated results. Show chat delivery status separately when chat is configured.

### Runtime upgrade preflight

Add a read-only command that checks whether configured invariant modules can run against representative state at a pinned block carrying the candidate runtime. Accept state from a chain endpoint or a Chopsticks fixture. Reuse the monitor's declaration and branch selection to report whether each check is runnable, deferred, unsupported, or encountered an execution error during preparation. Include the block hash, installed runtime identity, and execution runtime identity when required. Explain any layout, code-hash, or migration condition that prevents a check from running. [Runtime-aware invariant design](writing-invariants.md#runtime-aware-invariants)

### Chat log forwarding

Forward selected structured logs from the core and chain monitors to chat. Make forwarding opt-in. Each `logForwarding` entry references an existing `notifications` route by `notificationId`, so owners can reuse a provider account and send logs to a dedicated destination. Configure the minimum severity, included sources, batching interval, maximum messages per minute, and buffer size. An optional `chainGenesis` limits an entry to records tagged with that chain. Validate route references and limits at startup. [Chat provider configuration](operations.md#configure-chat-providers)

Example of the planned configuration with a route named `ops-logs`.

```ts
logForwarding: [
  {
    notificationId: "ops-logs",
    minLevel: "warn",
    sources: ["core", "monitor"],
    batchIntervalMs: 30_000,
    maxMessagesPerMinute: 2,
    maxBufferedRecords: 100,
  },
]
```

Keep local logs and the monitor's stdout protocol available. Format bounded batches with timestamps, severity, source, chain when present, and sanitized messages. Use a bounded queue for best-effort log delivery and prioritize invariant alerts and fork corrections. Record forwarding errors and dropped-record counts locally and exclude those diagnostics from forwarding to avoid a feedback loop.

### Fellowship governance

Exercise transaction preparation through a test-only target for existing Fellowship tracks. Add the live Pause adapter when the track and restricted proxy are deployed and verified. [Governance implementation plan](implementation/08-governance.md)

## Verification and performance acceptance

- **Operator quickstart.** From a clean deployment directory, start the Compose stack with the starter config and no chat credentials. Verify the selected services, a committed first result, and state retention across restart. Exercise the existing-node path and verify that an unreachable RPC, the wrong genesis, and an unwritable state directory each produce actionable diagnostics.
- **Guided operator setup.** Exercise setup with and without chat. Verify that the generated config starts through the direct Compose path, setup reports when a node is syncing, and a rerun after interruption reuses the config and volumes. Check that the generated config and terminal output contain only credential variable names and that a configured route can deliver an explicitly requested test message.
- **Operator status.** Verify a current evaluated result, a current unsupported result, a stale result, and a checkpoint ahead of the core. Include an orphaned result, a recorded gap, and an uncertain delivery. Check that each is presented with its correct status and that the inspector leaves both databases intact.
- **Runtime upgrade preflight.** Exercise a supported runtime, a code-hash change with matching storage layouts, and a migration that defers the check. Compare the preflight outcomes with the monitor's branch selection on the same pinned fixture. Treat missing required state as an explicit failure.
- **Chat log forwarding.** Verify forwarding is off by default and that enabled entries route matching core and monitor records by severity, source, and genesis. Send a test batch through a chat provider fixture and verify sensitive fields are absent. Simulate a burst and a provider outage to verify buffer and rate limits, local diagnostics, and timely delivery of invariant alerts and fork corrections when the provider is reachable.
- **Fellowship governance.** Verify transaction preparation against recorded Collectives evidence and keep the test target confined to fixtures. Verify the live Pause adapter against the deployed runtimes when available. [Governance acceptance](implementation/08-governance.md#acceptance)
