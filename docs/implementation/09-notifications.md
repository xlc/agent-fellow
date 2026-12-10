# 09. Notifications and fork corrections

Deliver provisional alerts from committed best-head results. If a fork orphans the source block, preserve the bug report and communicate its branch status in the original destination. Notification delivery runs independently of governance readiness, signing, and retries.

## Ownership and handoffs

- Own `src/notifications/chat.ts` for adapter setup and formatting, `src/notifications/state.ts` for notifier state, `scripts/notify.ts` for the bundled executable, and `tests/integration/notifications.test.ts` for delivery fixtures.
- Unit 07 owns the bounded script runner, durable receipt and action transactions, attempt claims, and retry scheduling. Reuse its action records as the delivery queue. A monitor ACK follows the core receipt transaction regardless of provider delivery. [Core plans, attempts, and delivery](07-core-incidents-and-scripts.md#plans-attempts-and-delivery)

## Implementation

### Executable contract

Use the shared request and result schemas in `src/notifications/protocol.ts` in the bundled executable. Dispatch through `runNotification()`, which supplies the notification environment and enforces the time and output limits. Build reconciliation input from the persisted send with `reconcileRequest()`. Keep credentials, raw provider responses, and raw SDK errors out of the payload, receipts, and diagnostics.

- **Common input.** Carry `version` (`1`), `operation` (`send` or `reconcile`), `deliveryId`, `attemptId`, `notificationId`, a non-secret `destination`, chain genesis and label, check ID and revision, and incident ID. Keep the delivery ID and original observation stable. Persist the payload used by each send attempt so an uncertain attempt can be reconciled after restart. Allocate a fresh attempt ID per invocation and use it to apply its completion.
- **Alert.** Carry `kind: "alert"`, original result ID, block hash and number, evaluated `warning` or `error`, and a short message. Include the block hash, delivery ID, and known branch status. If the block was orphaned before dispatch, include the replacement hash and report the violation on its original block.
- **Correction.** Carry `kind: "correction"`, the original result ID, delivery ID, block hash and number, the original provider receipt when available, and the replacement block hash and number from the correction frame. Render it as a separate message explaining that the original block was orphaned. Use the original delivery ID as a visible reference. Replacement results drive any new alert through unit 07.

Return a JSON result discriminated by `status`.

| Status | Meaning and core behavior |
| --- | --- |
| `delivered` | The provider accepted the message. Persist its opaque message ID from `receipt.messageId` when available. The bundled executable returns the ID supplied by the adapter. |
| `retryable` | Definitive non-delivery with a transient cause, such as a rejected rate-limited request. Retry only work still eligible to send. Persist the next deadline using the configured retry budget and backoff, with any validated `retryAfterMs` as a minimum wait. |
| `permanent` | Definitive non-delivery with a terminal cause, such as invalid credentials or a rejected destination. Surface the failure without an automatic retry. |
| `unknown` | Acceptance is uncertain. Invoke read-only `reconcile` once for that send, including when recovering after restart. If it cannot establish the outcome, retain the attempt for operator review. |

A timeout, crash, cancellation, invalid result, or restart with an unfinished send is `unknown` if the command may have made the request. A proven pre-spawn failure is definitive non-delivery. `reconcile` uses the original send attempt’s persisted payload and may return confirmed acceptance or definitive non-delivery. The latter requires evidence that the original send can no longer be accepted. Partial history or a failed lookup leaves the outcome unknown. An executable without reliable reconciliation returns `unknown` for that operation. Use a stable delivery ID as a provider idempotency key only if the selected adapter exposes verified support across process restarts. The ID alone provides local deduplication.

### Dispatch and fork handling

Connect the dispatch loop to `claimNotification()`, `runNotification()`, and `finishNotification()`. Claim only when a worker slot is free. Recover interrupted attempts before claiming new work, including read-only reconciliation using the original send payload. Keep the original notifier account and destination usable for corrections after a configuration change. Validate this path with the bundled adapters and the service restart fixture.

### Bundled adapters

Initialize just the configured Telegram, Slack, or Beeper Matrix adapter under Bun. Validate the adapter-qualified destination before posting. Send one bounded plain-text message per delivery with the block and correlation fields intact. Render check text as data and avoid mention expansion, attachments, and automatic message splitting. Review the pinned adapter's internal retry behavior and disable ambiguous reposts where configurable. Map provider responses to the executable contract and publish the verified limits of deduplication and reconciliation. [Chat SDK lifecycle](https://chat-sdk.dev/docs/api/chat#initialize--shutdown) · [Telegram adapter](https://chat-sdk.dev/adapters/official/telegram) · [Slack adapter](https://chat-sdk.dev/adapters/official/slack)

Use in-memory Chat SDK state for outbound-only Slack and Telegram. For Matrix, configure a private state directory under the service data directory and scope it to one homeserver, account, and device. Persist the session, sync, and encryption state required by the pinned adapter. Hold an exclusive process-owned lock on that state through process exit, including across chains, destinations, and core restart. A busy lock is retryable before any send. Close the adapter before its state store on both success and failure. Beeper's Matrix adapter exposes `shutdown()` and Chat SDK looks for `disconnect()`. Verify the pinned pair and call Matrix cleanup explicitly if the SDK does not invoke it. Preserve a confirmed receipt when cleanup reports a recoverable error. [Beeper persistence](https://github.com/beeper/chat-adapter-matrix#persistence) · [Matrix adapter source](https://github.com/beeper/chat-adapter-matrix/blob/main/src/index.ts)

## Acceptance

- Use the shared integration harness with a file-backed core database and deterministic transport. Deliver an alert before finality, then fork to a replacement that still violates the check. Verify one correction in the original destination, a separate replacement alert when eligible, no correction for a surviving ancestor, and no duplicate effects from replaying frames. [Unit 10 integration harness](10-integration-and-operations.md#integration-harness)
- Exercise a fork before dispatch, during a send, and while the core is offline. Simulate acceptance followed by a lost response or a crash before the receipt commit. Confirm that recovery records a proven success once and corrects it if orphaned. Verify that a queued alert delivers with the orphaned status, a retryable rejection can retry with that status, and an unresolvable attempt stays visible for review.
- Exercise a transient rejection with a retry hint, restart before the deadline, a permanent rejection, and a correction that itself retries. Verify the original route is used after a configuration change, new attempt IDs preserve the delivery ID, and notification failure leaves the monitor checkpoint, committed incident history, and governance progress intact.
- Run a replacement executable through the real script runner. Cover malformed, oversized, and timed-out results, bounded diagnostics, and credential isolation. Verify the bundled renderer preserves correlation fields in one message and treats check text as plain data.
- Smoke-test the pinned Chat SDK and each adapter with authorized test destinations under Bun. Record versions, permissions, destination format, observed message and receipt, shutdown evidence, and the retry and reconciliation limits. For Matrix, verify one encrypted delivery, device and state reuse after restart, and serialized access when two destinations share the state. Keep Bun compatibility provisional until the smoke tests pass. Run `bun run check` and `bun run test`.

See [executable checks and notifications](../architecture.md#executable-checks-and-notifications) and [core behavior](../architecture.md#core-behavior).
