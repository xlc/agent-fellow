import { Database } from "bun:sqlite"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { composeArguments, managedOverride } from "./compose.ts"
import { type Candidate, openUpdateJournal } from "./journal.ts"
import {
  imageDigest,
  imageRepository,
  repository,
  revisionPattern,
  serviceName,
  updateDirectory,
  updateRequest,
  updateSocket,
} from "./protocol.ts"

const statePath = join(updateDirectory, "updates.sqlite")
const socketDirectory = join(updateDirectory, "socket")
const sourceRevision = "org.opencontainers.image.revision"
const attemptLabel = "io.agent-fellow.update-attempt"
const dataMount = "/var/lib/agent-fellow"
const prefix = `${imageRepository}@`
const installOptions = z.strictObject({
  project: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  volume: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  config: z.string().startsWith("/").optional(),
})
const managedDeployment = z.looseObject({
  services: z.looseObject({
    [serviceName]: z.looseObject({
      image: z.string(),
      labels: z.record(z.string(), z.string()).default({}),
      environment: z.record(z.string(), z.string()),
    }),
  }),
  volumes: z.looseObject({
    "agent-data": z.object({ name: z.string(), external: z.literal(true) }),
  }),
})

function readDeployment(path: string) {
  return managedDeployment.parse(JSON.parse(readFileSync(path, "utf8")))
}

function writeJson(path: string, value: unknown) {
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flush: true,
  })
  renameSync(temporary, path)
  const directory = openSync(dirname(path), "r")
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

function bind(source: string, target: string) {
  return {
    type: "bind",
    source: source.replaceAll("$", () => "$$"),
    target,
    read_only: true,
    bind: { create_host_path: false },
  }
}

function initializeDeployment(
  cwd: string,
  installation: z.output<typeof installOptions>,
  reference: string,
) {
  const { project, volume, config } = installation
  writeJson(join(cwd, managedOverride), {
    name: project,
    services: {
      [serviceName]: {
        image: reference,
        pull_policy: "missing",
        environment: {
          AGENT_FELLOW_UPDATE_SOCKET: updateSocket,
          AGENT_FELLOW_UPDATE_ATTEMPT: "",
        },
        volumes: [
          {
            type: "volume",
            source: "agent-data",
            target: dataMount,
          },
          bind(join(cwd, socketDirectory), dirname(updateSocket)),
          ...(config ? [bind(config, "/opt/agent-fellow/config.ts")] : []),
        ],
      },
    },
    volumes: { "agent-data": { external: true, name: volume } },
  })
}

async function command(
  cwd: string,
  signal: AbortSignal,
  args: string[],
  timeout = 30_000,
) {
  signal.throwIfAborted()
  const child = Bun.spawn(args, {
    cwd,
    signal,
    timeout,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const [output, code] = await Promise.all([child.stdout.text(), child.exited])
  if (code !== 0)
    throw new Error(`${args.slice(0, 3).join(" ")} failed (exit ${code})`)
  return output.trim()
}

function compose(
  cwd: string,
  signal: AbortSignal,
  args: string[],
  timeout?: number,
) {
  return command(
    cwd,
    signal,
    ["docker", ...composeArguments(cwd), ...args],
    timeout,
  )
}

const containerSchema = z.object({
  Id: z.string().regex(/^[0-9a-f]{64}$/),
  Image: z.string().regex(imageDigest),
  Config: z.object({
    Image: z.string(),
    Labels: z.record(z.string(), z.string()),
  }),
  State: z.object({ Status: z.string() }),
  Mounts: z.array(
    z.object({
      Type: z.string(),
      Name: z.string().optional(),
      Source: z.string(),
      Destination: z.string(),
    }),
  ),
})

function usesDataVolume(
  container: z.output<typeof containerSchema>,
  name: string,
) {
  return container.Mounts.some(
    ({ Destination, Type, Name }) =>
      Destination === dataMount && Type === "volume" && Name === name,
  )
}

async function serviceContainer(
  cwd: string,
  signal: AbortSignal,
  attempt?: string,
) {
  const listing = await compose(cwd, signal, [
    "ps",
    "--quiet",
    ...(attempt ? ["--all"] : []),
    serviceName,
  ])
  const ids = listing.split(/\s+/)
  if (ids.some((id) => !/^[0-9a-f]{12,64}$/.test(id)))
    throw new Error("The Agent Fellow service container is unavailable")
  // Request only deployment metadata so the updater never reads container credentials.
  const raw = await command(cwd, signal, [
    "docker",
    "inspect",
    "--format",
    '{"Id":{{json .Id}},"Image":{{json .Image}},"Config":{"Image":{{json .Config.Image}},"Labels":{{json .Config.Labels}}},"State":{"Status":{{json .State.Status}}},"Mounts":{{json .Mounts}}}',
    ...ids,
  ])
  const containers = raw
    .split("\n")
    .map((line) => containerSchema.parse(JSON.parse(line)))
    .filter(
      ({ Config }) =>
        Config.Labels["com.docker.compose.oneoff"]?.toLowerCase() !== "true" &&
        (!attempt || Config.Labels[attemptLabel] === attempt),
    )
  const [container] = containers
  if (!container || containers.length !== 1)
    throw new Error("Expected one Agent Fellow service container")
  return container
}

async function runningContainer(cwd: string, signal: AbortSignal) {
  const container = await serviceContainer(cwd, signal)
  if (container.State.Status !== "running")
    throw new Error("Agent Fellow is not running")
  return container
}

async function verify(cwd: string, signal: AbortSignal, reference: string) {
  await command(
    cwd,
    signal,
    [
      "gh",
      "attestation",
      "verify",
      `oci://${reference}`,
      "--repo",
      repository,
      "--signer-workflow",
      `${repository}/.github/workflows/ci.yml`,
      "--source-ref",
      "refs/heads/master",
    ],
    60_000,
  )
}

async function image(cwd: string, signal: AbortSignal, reference: string) {
  const raw = await command(cwd, signal, [
    "docker",
    "image",
    "inspect",
    "--format",
    "{{json .}}",
    reference,
  ])
  return z
    .object({
      Id: z.string().regex(imageDigest),
      RepoDigests: z.array(z.string()),
      Config: z.object({
        Labels: z.object({
          [sourceRevision]: z.string().regex(revisionPattern),
        }),
      }),
    })
    .parse(JSON.parse(raw))
}

async function prepareCandidate(
  cwd: string,
  signal: AbortSignal,
): Promise<Candidate> {
  const raw = await command(cwd, signal, [
    "docker",
    "buildx",
    "imagetools",
    "inspect",
    "--format",
    "{{json .Manifest}}",
    `${imageRepository}:latest`,
  ])
  const { digest } = z
    .object({ digest: z.string().regex(imageDigest) })
    .parse(JSON.parse(raw))
  const reference = `${prefix}${digest}`
  await verify(cwd, signal, reference)
  await command(cwd, signal, ["docker", "pull", reference], 300_000)
  const pulled = await image(cwd, signal, reference)
  return {
    reference,
    imageId: pulled.Id,
    revision: pulled.Config.Labels[sourceRevision],
  }
}

export async function initializeUpdater(cwd: string, signal: AbortSignal) {
  if (statSync(join(cwd, managedOverride), { throwIfNoEntry: false }))
    throw new Error("The updater is already initialized")
  const container = await runningContainer(cwd, signal)
  const running = await image(cwd, signal, container.Image)
  const reference = [container.Config.Image, ...running.RepoDigests].find(
    (tag) =>
      tag.startsWith(prefix) && imageDigest.test(tag.slice(prefix.length)),
  )
  if (!reference)
    throw new Error(
      "Start a published Agent Fellow image before enabling updates",
    )
  await verify(cwd, signal, reference)
  const data = container.Mounts.find(
    ({ Destination }) => Destination === dataMount,
  )
  if (data?.Type !== "volume")
    throw new Error("The updater requires the Compose Agent Fellow data volume")
  const configMount = container.Mounts.find(
    ({ Type, Destination }) =>
      Type === "bind" && Destination === "/opt/agent-fellow/config.ts",
  )
  const installation = installOptions.parse({
    project: container.Config.Labels["com.docker.compose.project"],
    volume: data.Name,
    config: configMount?.Source,
  })
  mkdirSync(join(cwd, updateDirectory), { recursive: true, mode: 0o700 })
  mkdirSync(join(cwd, socketDirectory), { recursive: true, mode: 0o755 })
  chmodSync(join(cwd, updateDirectory), 0o700)
  chmodSync(join(cwd, socketDirectory), 0o755)
  initializeDeployment(cwd, installation, reference)
}

export function updaterStatus(cwd: string) {
  const dbPath = join(cwd, statePath)
  if (!statSync(dbPath, { throwIfNoEntry: false }))
    return "No update requests recorded."
  const journal = openUpdateJournal(dbPath)
  try {
    return journal.status() ?? "No update requests recorded."
  } finally {
    journal.close()
  }
}

export async function runUpdater(cwd: string, signal: AbortSignal) {
  const deploymentPath = join(cwd, managedOverride)
  readDeployment(deploymentPath)
  const socket = join(cwd, socketDirectory, "updater.sock")
  using lock = new Database(join(cwd, updateDirectory, "listener.sqlite"))
  lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE")
  const journal = openUpdateJournal(join(cwd, statePath))
  rmSync(socket, { force: true })
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: 16_384,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/update"
      )
        return new Response(null, { status: 404 })
      const parsed = updateRequest.safeParse(
        await request.json().catch(() => null),
      )
      if (!parsed.success) return new Response(null, { status: 400 })
      const event = parsed.data
      const now = Date.now()
      if (event.kind === "request")
        return Response.json({ status: journal.enqueue(event, now) })
      if (event.kind === "finish")
        journal.finish(event.job, event.lease, event.result, now)
      const delivery =
        event.kind === "poll" ? journal.poll(event, now) : undefined
      return Response.json({ status: journal.status(), delivery })
    },
  })
  try {
    chmodSync(socket, 0o666)
    while (!signal.aborted) {
      const job = journal.active()
      const now = Date.now()
      if (job && job.queuedAt + 3000 <= now) {
        try {
          if (job.phase === "queued") {
            const current = await runningContainer(cwd, signal)
            const candidate = await prepareCandidate(cwd, signal)
            const stillRunning = await runningContainer(cwd, signal)
            if (stillRunning.Id !== current.Id)
              throw new Error(
                "Agent Fellow changed while the release was being prepared",
              )
            if (
              !usesDataVolume(
                stillRunning,
                readDeployment(deploymentPath).volumes["agent-data"].name,
              )
            )
              throw new Error(
                "The managed volume differs from the running Agent Fellow volume",
              )
            if (candidate.imageId === current.Image)
              journal.complete(
                job.id,
                "current",
                `Build · ${candidate.revision.slice(0, 12)}`,
                Date.now(),
              )
            else {
              journal.install(job.id, candidate)
              continue
            }
          } else if (job.phase === "installing" && job.reference) {
            const deployment = readDeployment(deploymentPath)
            const service = deployment.services[serviceName]
            service.image = job.reference
            service.labels[attemptLabel] = job.id
            service.environment.AGENT_FELLOW_UPDATE_ATTEMPT = job.id
            writeJson(deploymentPath, deployment)
            const failure: unknown = await compose(
              cwd,
              signal,
              [
                "up",
                "-d",
                "--no-deps",
                "--no-build",
                "--pull",
                "never",
                serviceName,
              ],
              120_000,
            ).then(
              () => undefined,
              (error: unknown) => error,
            )
            signal.throwIfAborted()
            const current = await serviceContainer(cwd, signal, job.id).catch(
              (error) => {
                throw failure ?? error
              },
            )
            if (
              current.Image !== job.imageId ||
              current.Config.Image !== job.reference ||
              !usesDataVolume(current, deployment.volumes["agent-data"].name)
            )
              throw (
                failure ??
                new Error("Replacement is using an unexpected image or volume")
              )
            if (failure)
              console.warn(
                `Compose did not confirm update ${job.id}. Waiting for the replacement to report startup.`,
              )
            journal.starting(job.id, Date.now() + 120_000)
          } else if (
            job.phase === "starting" &&
            job.deadline !== null &&
            now >= job.deadline
          ) {
            journal.complete(
              job.id,
              "failed",
              "The replacement did not report startup before the deadline. Check the service logs.",
              now,
            )
            console.error(`Update ${job.id} timed out waiting for startup.`)
          }
        } catch (error) {
          if (signal.aborted) break
          console.error(
            `Update ${job.id} failed while ${job.phase}.`,
            error instanceof Error ? error.message : "",
          )
          journal.complete(
            job.id,
            "failed",
            job.phase === "queued"
              ? "The release could not be prepared. The running container was not replaced."
              : "The replacement could not be confirmed. Check the service logs.",
            Date.now(),
          )
        }
      }
      await sleep(500, undefined, { signal }).catch(() => {})
    }
  } finally {
    await server.stop(true)
    journal.close()
    rmSync(socket, { force: true })
  }
}
