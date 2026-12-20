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
import {
  composeArguments,
  composeProjectName,
  imageRepository,
  managedOverride,
  repository,
  serviceName,
  updateDirectory,
} from "./compose.ts"
import { type Candidate, openUpdateJournal, type UpdateJob } from "./journal.ts"
import { revisionPattern, updateRequest } from "./protocol.ts"

const statePath = join(updateDirectory, "updates.sqlite")
const socketDirectory = join(updateDirectory, "socket")
const updateSocket = "/run/agent-fellow-update/updater.sock"
const imageDigest = /^sha256:[0-9a-f]{64}$/
const sourceRevision = "org.opencontainers.image.revision"
const attemptLabel = "io.agent-fellow.update-attempt"
const dataMount = "/var/lib/agent-fellow"
const prefix = `${imageRepository}@`
const managedDeployment = z.looseObject({
  name: z.string().regex(composeProjectName),
  services: z.looseObject({
    [serviceName]: z.looseObject({
      image: z.string(),
      labels: z.record(z.string(), z.string()).default({}),
      environment: z.record(z.string(), z.string()),
    }),
  }),
  volumes: z.looseObject({
    "agent-data": z.object({
      name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      external: z.literal(true),
    }),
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
  if (!source.startsWith("/"))
    throw new Error("Expected an absolute Compose mount path")
  return {
    type: "bind",
    source: source.replaceAll("$", () => "$$"),
    target,
    read_only: true,
    bind: { create_host_path: false },
  }
}

function hostCommands(cwd: string, signal: AbortSignal) {
  async function run(args: string[], timeout = 30_000) {
    signal.throwIfAborted()
    const child = Bun.spawn(args, {
      cwd,
      signal,
      timeout,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    const [output, code] = await Promise.all([
      child.stdout.text(),
      child.exited,
    ])
    if (code !== 0)
      throw new Error(`${args.slice(0, 3).join(" ")} failed (exit ${code})`)
    return output.trim()
  }
  const docker = (args: string[], timeout?: number) =>
    run(["docker", ...args], timeout)
  return {
    docker,
    compose: (args: string[], timeout?: number) =>
      docker([...composeArguments(cwd), ...args], timeout),
    verify: (reference: string) =>
      run(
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
      ),
  }
}

type HostCommands = ReturnType<typeof hostCommands>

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

function matchesDeployment(
  container: z.output<typeof containerSchema>,
  project: string,
  volume: string,
) {
  return (
    container.Config.Labels["com.docker.compose.project"] === project &&
    container.Mounts.some(
      ({ Destination, Type, Name }) =>
        Destination === dataMount && Type === "volume" && Name === volume,
    )
  )
}

async function serviceContainer(host: HostCommands, attempt?: string) {
  const listing = await host.compose([
    "ps",
    "--quiet",
    ...(attempt ? ["--all"] : []),
    serviceName,
  ])
  const ids = listing.split(/\s+/)
  if (ids.some((id) => !/^[0-9a-f]{12,64}$/.test(id)))
    throw new Error("The Agent Fellow service container is unavailable")
  // Request only deployment metadata so the updater never reads container credentials.
  const raw = await host.docker([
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

async function runningContainer(host: HostCommands) {
  const container = await serviceContainer(host)
  if (container.State.Status !== "running")
    throw new Error("Agent Fellow is not running")
  return container
}

async function image(host: HostCommands, reference: string) {
  const raw = await host.docker([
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

async function prepareCandidate(host: HostCommands): Promise<Candidate> {
  const raw = await host.docker([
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
  await host.verify(reference)
  await host.docker(["pull", reference], 300_000)
  const pulled = await image(host, reference)
  return {
    reference,
    imageId: pulled.Id,
    revision: pulled.Config.Labels[sourceRevision],
  }
}

async function replaceContainer(
  host: HostCommands,
  deploymentPath: string,
  { id, reference, imageId, project, volume }: UpdateJob,
  signal: AbortSignal,
) {
  if (!reference || !imageId || !project || !volume)
    throw new Error("Missing the recorded update target")

  const deployment = readDeployment(deploymentPath)
  if (
    deployment.name !== project ||
    deployment.volumes["agent-data"].name !== volume
  )
    throw new Error(
      "The managed project or volume changed after the update was prepared",
    )
  const service = deployment.services[serviceName]
  service.image = reference
  service.labels[attemptLabel] = id
  service.environment.AGENT_FELLOW_UPDATE_ATTEMPT = id
  writeJson(deploymentPath, deployment)

  let composeFailure: unknown
  try {
    await host.compose(
      ["up", "-d", "--no-deps", "--no-build", "--pull", "never", serviceName],
      120_000,
    )
  } catch (error) {
    composeFailure = error
  }
  signal.throwIfAborted()
  // Compose can return an error after creating the expected replacement.
  try {
    const current = await serviceContainer(host, id)
    if (
      current.Image !== imageId ||
      current.Config.Image !== reference ||
      !matchesDeployment(current, project, volume)
    )
      throw new Error("Replacement is using an unexpected image or volume")
  } catch (error) {
    throw composeFailure ?? error
  }
  if (composeFailure)
    console.warn(
      `Compose did not confirm update ${id}. Waiting for the replacement to report startup.`,
    )
}

export async function initializeUpdater(cwd: string, signal: AbortSignal) {
  const host = hostCommands(cwd, signal)
  const deploymentPath = join(cwd, managedOverride)
  if (statSync(deploymentPath, { throwIfNoEntry: false }))
    throw new Error("The updater is already initialized")
  const container = await runningContainer(host)
  const running = await image(host, container.Image)
  const reference = [container.Config.Image, ...running.RepoDigests].find(
    (tag) =>
      tag.startsWith(prefix) && imageDigest.test(tag.slice(prefix.length)),
  )
  if (!reference)
    throw new Error(
      "Start a published Agent Fellow image before enabling updates",
    )
  await host.verify(reference)
  const data = container.Mounts.find(
    ({ Destination }) => Destination === dataMount,
  )
  if (data?.Type !== "volume")
    throw new Error("The updater requires the Compose Agent Fellow data volume")
  const configMount = container.Mounts.find(
    ({ Type, Destination }) =>
      Type === "bind" && Destination === "/opt/agent-fellow/config.ts",
  )
  const deployment = managedDeployment.parse({
    name: container.Config.Labels["com.docker.compose.project"],
    services: {
      [serviceName]: {
        image: reference,
        pull_policy: "missing",
        environment: {
          AGENT_FELLOW_UPDATE_SOCKET: updateSocket,
          AGENT_FELLOW_UPDATE_ATTEMPT: "",
        },
        volumes: [
          { type: "volume", source: "agent-data", target: dataMount },
          bind(join(cwd, socketDirectory), dirname(updateSocket)),
          ...(configMount
            ? [bind(configMount.Source, configMount.Destination)]
            : []),
        ],
      },
    },
    volumes: { "agent-data": { external: true, name: data.Name } },
  })
  mkdirSync(join(cwd, updateDirectory), { recursive: true, mode: 0o700 })
  mkdirSync(join(cwd, socketDirectory), { recursive: true, mode: 0o755 })
  chmodSync(join(cwd, updateDirectory), 0o700)
  chmodSync(join(cwd, socketDirectory), 0o755)
  writeJson(deploymentPath, deployment)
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
  const host = hostCommands(cwd, signal)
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
      if (event.kind === "finish") {
        journal.finish(event.job, event.lease, event.result, now)
        return Response.json({})
      }
      const delivery = journal.poll(event, now)
      return Response.json({ status: journal.status(), delivery })
    },
  })
  try {
    chmodSync(socket, 0o666)
    while (!signal.aborted) {
      const job = journal.active()
      const now = Date.now()
      if (job) {
        try {
          if (job.phase === "queued" && job.queuedAt + 3000 <= now) {
            const current = await runningContainer(host)
            const candidate = await prepareCandidate(host)
            const stillRunning = await runningContainer(host)
            if (stillRunning.Id !== current.Id)
              throw new Error(
                "Agent Fellow changed while the release was being prepared",
              )
            const deployment = readDeployment(deploymentPath)
            const project = deployment.name
            const volume = deployment.volumes["agent-data"].name
            if (!matchesDeployment(stillRunning, project, volume))
              throw new Error(
                "The managed project or volume differs from the running Agent Fellow service",
              )
            if (candidate.imageId === current.Image)
              journal.complete(
                job.id,
                "current",
                `Build · ${candidate.revision.slice(0, 12)}`,
                Date.now(),
              )
            else {
              journal.install(job.id, candidate, { project, volume })
              continue
            }
          } else if (job.phase === "installing") {
            await replaceContainer(host, deploymentPath, job, signal)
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
