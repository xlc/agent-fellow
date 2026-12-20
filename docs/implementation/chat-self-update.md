# Chat-triggered self-update

The standard Compose service accepts `update` from configured owners in allowed conversations. It runs the updater in the existing application process with the same permissions. [Commands](../operations.md#update-from-chat)

1. The [release installer](../../src/update/release.ts) resolves the public image tag to an immutable digest. Cosign verifies the build attestation from the release workflow. The installer extracts the application and dependencies for the running architecture into the existing Agent Fellow volume and runs the staged local preflight with the mounted configuration.
2. Agent Fellow records the selected release and the requesting conversation together, then shuts down cleanly. Compose restarts the service using its existing restart policy. The [container entrypoint](../../scripts/operator-container.ts) loads the staged release for the current base revision when its metadata and entrypoint are available. Otherwise it starts the application bundled with the image.
3. The [running service](../../src/update/service.ts) reports its version and chain status to the original conversation after startup. It checks the owner and conversation again before sending and retries definite transient failures. Chain synchronization continues independently.

The update reuses the SQLite caches and Matrix device state in place. Release selection and the pending startup message are stored independently of SQLite. A failed download, verification, or preflight leaves the current application running. Container logs show startup failures. Refresh the [Compose image](../operations.md#upgrade-the-compose-image) for Bun and base-system upgrades.
