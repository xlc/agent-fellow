# Chat-triggered self-update

The [shared command handler](../../src/notifications/commands.ts) accepts an argument-free `update` from configured owners in allowed conversations when the provider opts in. The host updater records the provider and event ID before acknowledging the request. Replays return the existing job, and concurrent requests report the active job. [Setup and commands](../operations.md#update-from-chat)

## Release and startup

1. The host resolves the published `latest` tag, verifies the immutable digest against the project's GitHub build attestation, and pulls that digest while Agent Fellow is running. It checks that the service is still running on the same container before replacing it. An identical platform image needs no restart. [Publication workflow](../../.github/workflows/ci.yml) · [GitHub provenance verification](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)
2. The host records the digest and attempt before replacing just `agent-fellow` in the existing Compose project. The replacement uses the existing volume and owner configuration. The updater checks the observed image, volume and attempt label, including when Compose exits with an error after creating the replacement. Only the Agent Fellow container can reach the mounted updater socket, so the deployment trusts its configured code and scripts. [Host updater](../../src/update/host.ts)
3. The new core reports its embedded revision and live monitor status after local preflight and core database initialization, once it has launched its chain sessions. This confirms startup even while chain sessions are synchronizing. A report for a different attempt or revision cannot complete the job. The host records a failure if the startup deadline passes. [Startup and status](../../src/core/service.ts)

Updates reuse the application volume in place. Empty SQLite caches initialize on startup. For cache recovery, reset the core and monitor databases together to keep checkpoints and receipts aligned. Preserve owner configuration, credentials and Matrix device state. The separate host job record survives cache resets. [Checkpoint and receipt checks](../operations.md#rebuild-a-monitor-from-a-surviving-core-database)

## Confirmation

The running process rechecks the original provider, owner and conversation before sending the result. The result contains the version and the status captured for that startup. Slack uses a channel message, Telegram preserves the topic, and Matrix uses the configured device session. [Update client](../../src/update/client.ts) · [Notification delivery](../../src/core/notification-dispatcher.ts)

The updater stores the provider receipt. Definite transient delivery failures are retried with bounded backoff. If the provider replied and the updater is temporarily unavailable, the client retries recording that receipt. If delivery is uncertain, the updater records that outcome so an automatic resend cannot duplicate the message. [Update journal](../../src/update/journal.ts)
