import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { validateConfig } from "../../src/config.ts"
import { UpdateClient } from "../../src/update/client.ts"
import {
  composeArguments,
  managedOverride,
  updateDirectory,
} from "../../src/update/compose.ts"
import { openUpdateJournal } from "../../src/update/journal.ts"
import {
  type UpdateRequest,
  updateReply,
  updateRequest,
} from "../../src/update/protocol.ts"
import { root, waitForCli } from "../fixtures/service-rpc.ts"

const identity = {
  providerId: "ops",
  eventId: "message-1",
  ownerUserId: "23",
  destination: "telegram:-100123:12",
}

test.skipIf(process.getuid?.() === 0)(
  "an inaccessible managed pin blocks the operator from falling back to latest",
  () => {
    const directory = mkdtempSync(join("/tmp", "fellow-update-"))
    const state = join(directory, updateDirectory)
    try {
      expect(composeArguments(directory)).toEqual([
        "compose",
        "-f",
        "compose.yaml",
      ])
      mkdirSync(state)
      writeFileSync(
        join(directory, managedOverride),
        '{"name":"pinned-project"}',
      )
      chmodSync(state, 0o000)
      expect(() => composeArguments(directory)).toThrow(
        expect.objectContaining({ code: "EACCES" }),
      )
    } finally {
      chmodSync(state, 0o700)
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

async function waitFor(check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 7500
  while (performance.now() < deadline) {
    if (await check()) return
    await sleep(50)
  }
  throw new Error("Timed out waiting for the updater fixture")
}

test("the service connects to the host updater with dry-run disabled", async () => {
  const directory = mkdtempSync(join("/tmp", "fellow-update-"))
  const unix = join(directory, "updater.sock")
  const config = join(directory, "config.ts")
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      dataDirectory: directory,
      dryRun: false,
      chains: [
        {
          genesis: `0x${"a".repeat(64)}`,
          label: "Fixture",
          rpc: "ws://fixture",
        },
      ],
    })}`,
  )
  let polled = false
  const server = Bun.serve({
    unix,
    async fetch(request) {
      polled = updateRequest.parse(await request.json()).kind === "poll"
      return Response.json({})
    },
  })
  const log = Bun.file(join(directory, "service.log"))
  const service = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(root, "src/main.ts"),
      "--config",
      config,
    ],
    {
      env: { ...process.env, AGENT_FELLOW_UPDATE_SOCKET: unix },
      stdout: "ignore",
      stderr: log,
      timeout: 7000,
    },
  )
  try {
    await waitForCli(() => service, log)("host updater poll", () => polled)
  } finally {
    service.kill()
    await service.exited
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the update client retries only the receipt after an updater outage", async () => {
  const directory = mkdtempSync(join("/tmp", "fellow-update-"))
  const unix = join(directory, "updater.sock")
  const stop = new AbortController()
  const delivery = {
    job: crypto.randomUUID(),
    lease: crypto.randomUUID(),
    providerId: identity.providerId,
    ownerUserId: identity.ownerUserId,
    destination: identity.destination,
    text: "Agent Fellow updated and started",
  }
  const receipts: UpdateRequest[] = []
  let claimed = false
  const server = Bun.serve({
    unix,
    async fetch(request) {
      const parsed = updateRequest.parse(await request.json())
      if (parsed.kind === "finish") {
        receipts.push(parsed)
        if (receipts.length === 1) return new Response(null, { status: 503 })
      } else if (parsed.kind === "poll" && !claimed) {
        claimed = true
        return Response.json({ delivery })
      }
      return Response.json({})
    },
  })
  const config = validateConfig(
    {
      chatWebhook: { port: 8080 },
      chatProviders: [
        {
          id: identity.providerId,
          kind: "telegram",
          botTokenEnv: "TELEGRAM_TOKEN",
          commands: {
            signingSecretEnv: "TELEGRAM_SECRET",
            ownerUserIds: [identity.ownerUserId],
            channelIds: [identity.destination.slice("telegram:".length)],
          },
        },
      ],
      chains: [
        {
          genesis: `0x${"a".repeat(64)}`,
          label: "Fixture",
          rpc: "ws://fixture",
        },
      ],
    },
    directory,
  )
  const sends: string[][] = []
  const client = new UpdateClient(unix, undefined, stop.signal)
  const running = client.run(
    config,
    () => "Fixture",
    async (...message) => {
      sends.push(message)
      return { status: "delivered", receipt: { messageId: "1" } }
    },
  )
  try {
    await waitFor(() => receipts.length === 2)
    expect(sends).toEqual([
      [identity.providerId, identity.destination, delivery.text],
    ])
    expect(receipts[0]).toEqual(receipts[1])
    expect(receipts[1]).toEqual({
      kind: "finish",
      job: delivery.job,
      lease: delivery.lease,
      result: { status: "delivered", receipt: { messageId: "1" } },
    })
  } finally {
    stop.abort()
    await running
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 10_000)

test("update results keep their route across restart and ambiguous sends are not retried", () => {
  const directory = mkdtempSync(join("/tmp", "fellow-update-"))
  const path = join(directory, "updates.sqlite")
  try {
    const first = openUpdateJournal(path)
    first.enqueue(identity, 1)
    const job = first.active()?.id ?? ""
    expect(job).toBeTruthy()
    first.enqueue(
      { ...identity, eventId: "other", destination: "telegram:-100456" },
      2,
    )
    const release = {
      reference: "image",
      imageId: "image-id",
      revision: "revision",
    }
    const deployment = { project: "project", volume: "agent-data" }
    const boot = {
      kind: "poll",
      startup: {
        revision: release.revision,
        attempt: job,
        status: "Running new build. Fixture synchronizing.",
      },
    } as const
    first.install(job, release, deployment)
    expect(first.poll(boot, 3)).toBeUndefined()
    first.starting(job, 20)
    first.close()

    const restarted = openUpdateJournal(path)
    try {
      expect(
        restarted.poll(
          {
            kind: "poll",
            startup: { revision: "old", attempt: job, status: "old" },
          },
          3,
        ),
      ).toBeUndefined()
      expect(
        restarted.poll(
          { ...boot, startup: { ...boot.startup, attempt: "other" } },
          3,
        ),
      ).toBeUndefined()
      const firstDelivery = restarted.poll(boot, 4)
      expect(firstDelivery).toMatchObject({
        job,
        destination: identity.destination,
        ownerUserId: identity.ownerUserId,
      })
      expect(restarted.poll(boot, 5)).toBeUndefined()
      restarted.finish(
        job,
        firstDelivery?.lease ?? "",
        { status: "retryable", retryAfterMs: 3000 },
        6,
      )
      expect(restarted.poll(boot, 3005)).toBeUndefined()
      const second = restarted.poll(boot, 3006)
      expect(second?.text).toBe(firstDelivery?.text)
      expect(second?.lease).not.toBe(firstDelivery?.lease)
      restarted.finish(job, second?.lease ?? "", { status: "unknown" }, 3007)
      expect(restarted.poll(boot, 5000)).toBeUndefined()
      expect(restarted.status()).toBe(
        `Agent Fellow updated and started · ${job.slice(0, 8)} · Chat delivery uncertain`,
      )
      restarted.enqueue({ ...identity, eventId: "other" }, 5001)
      expect(restarted.active()).toBeNull()
      restarted.enqueue({ ...identity, eventId: "late" }, 5002)
      const late = restarted.active()?.id ?? ""
      restarted.install(late, release, deployment)
      restarted.starting(late, 5003)
      expect(
        restarted.poll(
          { ...boot, startup: { ...boot.startup, attempt: late } },
          5003,
        ),
      ).toBeUndefined()
      expect(restarted.active()?.phase).toBe("starting")
    } finally {
      restarted.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("host updater pins a different image, resumes startup after interruption and reuses the Compose volume", async () => {
  const directory = mkdtempSync(join("/tmp", "fellow-update-"))
  const fixture = fileURLToPath(
    new URL("../fixtures/update-host-cli.ts", import.meta.url),
  )
  const script = fileURLToPath(
    new URL("../../scripts/update-host.ts", import.meta.url),
  )
  const env = { ...process.env, PATH: `${directory}:${process.env.PATH}` }
  const digest = (character: string) => `sha256:${character.repeat(64)}`
  const original = {
    digest: digest("a"),
    id: digest("b"),
    revision: "c".repeat(40),
  }
  const candidate = {
    digest: digest("d"),
    id: digest("e"),
    revision: "f".repeat(40),
  }
  const write = (path: string, content: unknown) =>
    writeFileSync(join(directory, path), JSON.stringify(content))
  const start = (command: string) =>
    Bun.spawn([process.execPath, "--no-env-file", script, command], {
      cwd: directory,
      env,
      stdout: "ignore",
      stderr: "inherit",
    })
  const unix = join(directory, updateDirectory, "socket", "updater.sock")
  async function send(request: UpdateRequest) {
    const response = await fetch("http://localhost/update", {
      method: "POST",
      unix,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(2000),
    })
    expect(response.ok).toBe(true)
    return updateReply.parse(await response.json())
  }
  const boot = { kind: "poll" } as const
  const waitForStatus = (expected: string) =>
    waitFor(
      async () => (await send(boot)).status?.startsWith(expected) === true,
    )
  const hosts: ReturnType<typeof start>[] = []
  try {
    write("compose.yaml", {})
    write("running.json", original)
    write("candidate.json", candidate)
    for (const cli of ["docker", "gh"]) {
      writeFileSync(
        join(directory, cli),
        `#!/bin/sh\nUPDATE_FIXTURE_CLI=${cli} exec '${process.execPath}' --no-env-file '${fixture}' "$@"\n`,
        { mode: 0o700 },
      )
    }
    expect(await start("init").exited).toBe(0)
    const first = start("serve")
    hosts.push(first)
    await waitFor(() => existsSync(unix))
    const accepted = await send({ ...identity, kind: "request" })
    expect(await send({ ...identity, kind: "request" })).toEqual(accepted)
    await waitForStatus("Waiting for Agent Fellow to start")
    const pin = JSON.parse(
      readFileSync(join(directory, managedOverride), "utf8"),
    )
    const attempt =
      pin.services["agent-fellow"].environment.AGENT_FELLOW_UPDATE_ATTEMPT
    expect(pin.volumes).toEqual({
      "agent-data": { external: true, name: "test-agent-volume" },
    })
    expect(pin.services["agent-fellow"].image).toBe(
      `ghcr.io/xlc/agent-fellow@${candidate.digest}`,
    )
    first.kill()
    expect(await first.exited).toBe(0)
    const resumed = start("serve")
    hosts.push(resumed)
    await waitFor(() => existsSync(unix))
    expect(
      (
        await send({
          ...boot,
          startup: {
            attempt,
            revision: original.revision,
            status: "Old image",
          },
        })
      ).delivery,
    ).toBeUndefined()
    const status = "0.1.0+ffffffffffff\nFixture synchronizing"
    const replacement = {
      ...boot,
      startup: { attempt, revision: candidate.revision, status },
    }
    write("running.json", { ...candidate, attempt, status: "running" })
    const { delivery } = await send(replacement)
    expect(delivery?.destination).toBe(identity.destination)
    expect(delivery?.text).toBe(
      `Agent Fellow updated and started · ${attempt.slice(0, 8)}\n${status}`,
    )
    if (!delivery) throw new Error("Missing startup notification")
    await send({
      kind: "finish",
      job: delivery.job,
      lease: delivery.lease,
      result: { status: "delivered", receipt: { messageId: "1" } },
    })
    expect((await send(replacement)).delivery).toBeUndefined()
    await send({ ...identity, eventId: "message-2", kind: "request" })
    await waitForStatus("Already running the current release")
    write("candidate.json", { ...original, rejectPull: true })
    await send({ ...identity, eventId: "message-3", kind: "request" })
    await waitForStatus("Update failed")
    write("candidate.json", original)
    write(managedOverride, {
      ...pin,
      volumes: { "agent-data": { external: true, name: "other-volume" } },
    })
    await send({ ...identity, eventId: "message-4", kind: "request" })
    await waitForStatus("Update failed")
    write(managedOverride, pin)
    write("candidate.json", { ...original, stopDuringPull: true })
    await send({ ...identity, eventId: "message-5", kind: "request" })
    await waitForStatus("Update failed")
    expect(
      JSON.parse(readFileSync(join(directory, "running.json"), "utf8")).status,
    ).toBe("exited")

    resumed.kill()
    expect(await resumed.exited).toBe(0)
    const journal = openUpdateJournal(
      join(directory, updateDirectory, "updates.sqlite"),
    )
    try {
      journal.enqueue(
        { ...identity, eventId: "interrupted-install" },
        Date.now(),
      )
      const job = journal.active()
      if (!job) throw new Error("Missing interrupted update")
      journal.install(
        job.id,
        {
          reference: `ghcr.io/xlc/agent-fellow@${original.digest}`,
          imageId: original.id,
          revision: original.revision,
        },
        { project: "test-project", volume: "test-agent-volume" },
      )
    } finally {
      journal.close()
    }
    write(managedOverride, {
      ...pin,
      name: "other-project",
      volumes: { "agent-data": { external: true, name: "other-volume" } },
    })
    hosts.push(start("serve"))
    await waitFor(() => existsSync(unix))
    await waitForStatus("Update failed")
    const calls: string[][] = readFileSync(
      join(directory, "calls.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(calls.filter((args) => args.includes("up"))).toEqual([
      [
        "docker",
        "compose",
        "-f",
        "compose.yaml",
        "--project-name",
        "test-project",
        "-f",
        managedOverride,
        "up",
        "-d",
        "--no-deps",
        "--no-build",
        "--pull",
        "never",
        "agent-fellow",
      ],
    ])
    expect(
      calls.some((args) =>
        args.includes(`oci://ghcr.io/xlc/agent-fellow@${candidate.digest}`),
      ),
    ).toBe(true)
  } finally {
    for (const host of hosts) host.kill()
    await Promise.all(hosts.map((host) => host.exited))
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
