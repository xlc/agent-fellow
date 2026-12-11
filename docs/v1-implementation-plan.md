# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, and setting host-specific budgets are outside this plan’s scope.

## Remaining work

### Bundled deployment verification

Run the bundled quickstart against the live Polkadot network in an isolated Compose project with fresh relay and Asset Hub volumes. Confirm both nodes reach readiness before the monitor starts. Record the first committed checkpoint and check outcomes on the deployed runtime. Restart the stack with the same volumes and confirm that the checkpoint advances. [Operator quickstart](operations.md#operator-quickstart)

### Runtime upgrade preflight

Add a read-only command that checks whether configured invariant modules can run against representative state at a pinned block carrying the candidate runtime. Accept state from a chain endpoint or a Chopsticks fixture. Reuse the monitor's declaration and branch selection to report whether each check is runnable, deferred, unsupported, or encountered an execution error during preparation. Include the block hash, installed runtime identity, and execution runtime identity when required. Explain any layout, code-hash, or migration condition that prevents a check from running. [Runtime-aware invariant design](writing-invariants.md#runtime-aware-invariants)

### Invariant generation

Add the remaining checks and runtime coverage across the five runtimes, starting with exact reads and incremental counts. Then add keyed joins and measure the graph and hash checks. [Invariant check implementation plan](invariant-generation-plan.md)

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

### Fellowship transaction fixtures

Exercise transaction preparation through a test-only target for existing Fellowship retention tracks. [Governance implementation plan](implementation/08-governance.md#transaction-preparation-fixtures)

## Blocked

### Live Fellowship Pause adapter

Requires deployed and verified Collectives Pause tracks and a restricted proxy, plus an Asset Hub runtime that accepts the enacted Pause call. [Live adapter prerequisites and acceptance](implementation/08-governance.md#blocked-live-pause-adapter)

## Verification and performance acceptance

- **Runtime upgrade preflight.** Exercise a supported runtime, a code-hash change with matching storage layouts, and a migration that defers the check. Compare the preflight outcomes with the monitor's branch selection on the same pinned fixture. Treat missing required state as an explicit failure.
- **Invariant generation.** Compare incremental results with a full calculation and verify recovery and runtime coverage. [Catalog acceptance](invariant-generation-plan.md#storage-and-acceptance)
- **Chat log forwarding.** Verify forwarding is off by default and that enabled entries route matching core and monitor records by severity, source, and genesis. Send a test batch through a chat provider fixture and verify sensitive fields are absent. Simulate a burst and a provider outage to verify buffer and rate limits, local diagnostics, and timely delivery of invariant alerts and fork corrections when the provider is reachable.
- **Fellowship transaction fixtures.** Verify prepared calls against recorded Collectives evidence and keep the target confined to fixtures. [Governance fixture acceptance](implementation/08-governance.md#transaction-preparation-fixtures)
