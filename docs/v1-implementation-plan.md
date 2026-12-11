# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Provisioning chat accounts, administering live deployments, setting host-specific budgets, and investigating the known Asset Hub issuance discrepancy are outside this plan’s scope.

## Remaining work

Runtime upgrade preflight, chat log forwarding, and governance fixture work can proceed independently. The [operator quickstart](operations.md#operator-quickstart) documents the Compose and guided setup paths.

### Bundled deployment verification

Verify the bundled quickstart on fresh relay and Asset Hub volumes against the live network. Observe the node and monitor transitions in the operator status output, confirm the first committed results on the deployed runtime, and restart the stack using the same volumes.

### Runtime upgrade preflight

Add a read-only command that checks whether configured invariant modules can run against representative state at a pinned block carrying the candidate runtime. Accept state from a chain endpoint or a Chopsticks fixture. Reuse the monitor's declaration and branch selection to report whether each check is runnable, deferred, unsupported, or encountered an execution error during preparation. Include the block hash, installed runtime identity, and execution runtime identity when required. Explain any layout, code-hash, or migration condition that prevents a check from running. [Runtime-aware invariant design](writing-invariants.md#runtime-aware-invariants)

### Invariant generation

Implement the 178 planned state checks across the five runtimes, starting with existing check coverage, exact reads and incremental counts. Then add keyed joins and the measured graph and hash checks. [Invariant check implementation plan](invariant-generation-plan.md)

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

- **Bundled deployment verification.** Confirm the relay and Asset Hub nodes reach readiness before the monitor starts. Record the monitor checkpoint, the evaluated and unavailable outcomes on the deployed runtime, and how the checkpoint advances after restart.
- **Runtime upgrade preflight.** Exercise a supported runtime, a code-hash change with matching storage layouts, and a migration that defers the check. Compare the preflight outcomes with the monitor's branch selection on the same pinned fixture. Treat missing required state as an explicit failure.
- **Chat log forwarding.** Verify forwarding is off by default and that enabled entries route matching core and monitor records by severity, source, and genesis. Send a test batch through a chat provider fixture and verify sensitive fields are absent. Simulate a burst and a provider outage to verify buffer and rate limits, local diagnostics, and timely delivery of invariant alerts and fork corrections when the provider is reachable.
- **Fellowship governance.** Verify transaction preparation against recorded Collectives evidence and keep the test target confined to fixtures. Verify the live Pause adapter against the deployed runtimes when available. [Governance acceptance](implementation/08-governance.md#acceptance)
