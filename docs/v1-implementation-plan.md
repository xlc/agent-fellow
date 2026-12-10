# agent-fellow V1 implementation plan

This plan tracks the remaining V1 work. The [architecture](architecture.md), [invariant authoring guide](writing-invariants.md), and [operations guide](operations.md) describe the service contracts.

Operating deployments, configuring their provider accounts, setting host-specific budgets, and investigating the known Asset Hub issuance discrepancy are outside this plan’s scope.

## Remaining work

Implement operator status first, then runtime upgrade preflight. Chat log forwarding and governance fixture work can proceed independently.

### Operator status

Extend `scripts/inspect-state.ts` with a read-only service summary. Read the core and selected monitor databases by genesis hash. Show the applied best block, finalized boundary, recent synchronization gaps, and latest surviving outcome per configured check revision with its age. Show pending and uncertain notifications with their original provider, destination, and delivery ID. Provide human-readable and machine-readable output.

Read a snapshot of each database and record the checkpoint used for the comparison. Report missing or stale results and monitor results awaiting core ingestion explicitly. A stored checkpoint establishes local progress. RPC tip lag and process liveness require separate evidence. [Current operating procedure](operations.md#check-service-and-monitor-health)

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

- **Operator status.** Verify a current evaluated result, a current unsupported result, a stale result, and a checkpoint ahead of the core. Include an orphaned result, a recorded gap, and an uncertain delivery. Check that each is presented with its correct status and that the inspector leaves both databases intact.
- **Runtime upgrade preflight.** Exercise a supported runtime, a code-hash change with matching storage layouts, and a migration that defers the check. Compare the preflight outcomes with the monitor's branch selection on the same pinned fixture. Treat missing required state as an explicit failure.
- **Chat log forwarding.** Verify forwarding is off by default and that enabled entries route matching core and monitor records by severity, source, and genesis. Send a test batch through a chat provider fixture and verify sensitive fields are absent. Simulate a burst and a provider outage to verify buffer and rate limits, local diagnostics, and timely delivery of invariant alerts and fork corrections when the provider is reachable.
- **Fellowship governance.** Verify transaction preparation against recorded Collectives evidence and keep the test target confined to fixtures. Verify the live Pause adapter against the deployed runtimes when available. [Governance acceptance](implementation/08-governance.md#acceptance)
