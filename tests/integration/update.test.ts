import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "../../src/config.ts"
import { readRelease, writeRelease } from "../../src/update/release.ts"
import { ReleaseUpdates } from "../../src/update/service.ts"

const base = "a".repeat(40)
const revision = "b".repeat(40)
const digest = `sha256:${"c".repeat(64)}`
const request = {
  providerId: "ops",
  ownerUserId: "U10",
  destination: "slack:C10",
}

test("Compose updates verify before switching and report the running release after restart", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "fellow-release-"))
  const archive = join(fixture, "image.tar")
  const source = join(fixture, "opt/agent-fellow")
  const volume = join(fixture, "volume")
  const directory = join(volume, ".release")
  const previousPath = process.env.PATH
  try {
    await mkdir(join(source, "src/operator"), { recursive: true })
    await mkdir(join(source, "scripts"))
    await mkdir(volume)
    await writeFile(join(volume, "agent.sqlite"), "existing cache")
    await writeFile(join(source, "BUILD_REVISION"), revision)
    await writeFile(join(source, "src/operator/container.ts"), "export {}")
    await writeFile(
      join(source, "scripts/operator-container.ts"),
      `
      if (process.argv.slice(2).join(' ') !== 'check --local') process.exit(1)
    `,
    )
    expect(
      await Bun.spawn(["tar", "-cf", archive, "-C", fixture, "opt"]).exited,
    ).toBe(0)
    await writeFile(
      join(fixture, "crane"),
      `#!/bin/sh
case "$1" in
  digest) printf '%s\\n' '${digest}' ;;
  config|export)
    test "$4" = 'ghcr.io/xlc/agent-fellow@${digest}' || exit 1
    test -f '${fixture}/verified' || exit 1
    if [ "$1" = config ]; then
      printf '%s\\n' '{"config":{"Labels":{"org.opencontainers.image.revision":"${revision}"}}}'
    else
      cat '${archive}'
    fi ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    )
    await writeFile(
      join(fixture, "cosign"),
      `#!/bin/sh
test ! -f '${fixture}/reject' && touch '${fixture}/verified'
`,
      { mode: 0o700 },
    )
    process.env.PATH = `${fixture}:${previousPath}`

    const config = validateConfig(
      {
        dryRun: false,
        dataDirectory: volume,
        chatWebhook: { port: 8080 },
        chatProviders: [
          {
            id: request.providerId,
            kind: "slack",
            botTokenEnv: "SLACK_TOKEN",
            commands: {
              signingSecretEnv: "SLACK_SECRET",
              teamId: "T10",
              ownerUserIds: [request.ownerUserId],
              channelIds: ["C10"],
            },
          },
        ],
        chains: [
          {
            genesis: `0x${base}000000000000000000000000`,
            label: "Fixture",
            rpc: "ws://fixture",
          },
        ],
      },
      fixture,
    )

    async function run(
      current: string,
      enqueue: boolean,
      delivery: "delivered" | "retryable" | "cancelled" = "delivered",
      timeoutMs = 4000,
    ) {
      const messages: string[][] = []
      const stop = new AbortController()
      const updates = new ReleaseUpdates(directory, base, current)
      let restarted = false
      if (delivery === "cancelled") stop.abort()
      const running = updates.run(
        config,
        () => "Version · fixture\nFixture: synchronizing",
        async (...message) => {
          messages.push(message)
          stop.abort()
          return delivery === "retryable"
            ? { status: "retryable", retryAfterMs: 30_000 }
            : { status: "delivered" }
        },
        () => {
          restarted = true
          stop.abort()
        },
        AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]),
      )
      if (enqueue) {
        await Bun.sleep(10)
        expect(updates.request(request)).toBe("Update requested.")
      }
      await running
      return { restarted, messages }
    }

    const reject = join(fixture, "reject")
    await writeFile(reject, "")
    expect(await run(base, true)).toEqual({
      restarted: false,
      messages: [
        [
          request.providerId,
          request.destination,
          "Update failed. Agent Fellow is still running. Check the service logs.",
        ],
      ],
    })
    expect(readRelease(directory, base)).toBeUndefined()
    await rm(reject)

    expect(await run(base, true)).toEqual({ restarted: true, messages: [] })
    expect(readRelease(directory, base)).toMatchObject({
      base,
      revision,
      request,
    })
    expect(readRelease(directory, revision)).toBeUndefined()
    expect(await readFile(join(volume, "agent.sqlite"), "utf8")).toBe(
      "existing cache",
    )

    expect(await run(revision, false, "cancelled")).toEqual({
      restarted: false,
      messages: [],
    })
    expect(readRelease(directory, base)?.request).toEqual(request)
    const confirmation = {
      restarted: false,
      messages: [
        [
          request.providerId,
          request.destination,
          "Agent Fellow updated and started.\nVersion · fixture\nFixture: synchronizing",
        ],
      ],
    }
    expect(await run(revision, false, "retryable")).toEqual(confirmation)
    expect(readRelease(directory, base)?.request).toEqual(request)
    expect(await run(revision, false, "delivered", 20)).toEqual({
      restarted: false,
      messages: [],
    })
    const delayed = readRelease(directory, base)
    if (!delayed) throw new Error("Missing delayed confirmation")
    expect(delayed.retryAt).toBeGreaterThan(Date.now())
    writeRelease(directory, { ...delayed, retryAt: 0 })
    expect(await run(revision, false)).toEqual(confirmation)
    expect(readRelease(directory, base)?.request).toBeUndefined()

    const active = readRelease(directory, base)
    if (!active) throw new Error("Missing activated release")
    await rm(join(directory, active.directory), { recursive: true })
    expect(readRelease(directory, base)).toBeUndefined()
    await writeFile(join(directory, "active.json"), "{")
    expect(readRelease(directory, base)).toBeUndefined()
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(fixture, { recursive: true, force: true })
  }
}, 15_000)
