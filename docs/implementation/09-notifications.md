# 09. Notifications and fork corrections

## Remaining verification

- Send a test alert and a fork correction to authorized Slack and Telegram test destinations through the bundled executable. Record the adapter versions, required permissions, destination format, returned message IDs and process exit status. Keep tokens out of evidence. Local fixtures already cover bounded plain text, rate limiting and uncertain sends. [Slack and Telegram configuration](../operations.md#send-alerts-to-slack-and-telegram)
- Repeat the encrypted Matrix smoke test when configuring the deployment homeserver. Use the intended device and private state directory. Verify the room receives an encrypted alert and a separately correlated correction across process restart. An isolated Synapse server has already verified encryption and session reuse with the Linux release image. [Matrix configuration and verification](../operations.md#send-alerts-to-encrypted-matrix-rooms)
- Include the configured provider state in the release restore drill. [Integration and operations](10-integration-and-operations.md#deployment-and-recovery)

The [architecture](../architecture.md#executable-checks-and-notifications) defines notification ownership. The [executable protocol](../../src/notifications/protocol.ts) and [delivery tests](../../tests/integration/notifications.test.ts) specify alert, correction, retry and reconciliation behavior.
