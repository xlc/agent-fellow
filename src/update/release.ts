import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { z } from "zod"
import { containerConfigPath } from "./compose.ts"
import { revisionPattern } from "./version.ts"

export const releaseDirectory = "/var/lib/agent-fellow/.release"
export const operatorModule = "src/operator/container.ts"
const image = "ghcr.io/xlc/agent-fellow"
const digestPattern = /^sha256:[0-9a-f]{64}$/
export const releaseName = /^app-[A-Za-z0-9]{6}$/

const updateIdentity = z.object({
  providerId: z.string(),
  eventId: z.string(),
  ownerUserId: z.string(),
  destination: z.string(),
})
export type UpdateIdentity = z.output<typeof updateIdentity>

const releaseState = z.object({
  base: z.string().regex(revisionPattern),
  revision: z.string().regex(revisionPattern),
  directory: z.string().regex(releaseName),
  request: updateIdentity.optional(),
  retryAt: z.int().nonnegative().optional(),
})
type ReleaseState = z.output<typeof releaseState>

export function readRelease(directory: string, base: string) {
  try {
    const parsed = releaseState.safeParse(
      JSON.parse(readFileSync(join(directory, "active.json"), "utf8")),
    )
    if (!parsed.success || parsed.data.base !== base) return
    const state = parsed.data
    const application = join(directory, state.directory)
    if (
      readFileSync(join(application, "BUILD_REVISION"), "utf8").trim() ===
        state.revision &&
      statSync(join(application, operatorModule)).isFile()
    )
      return state
  } catch (error) {
    if (error instanceof SyntaxError) return
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export function writeRelease(directory: string, state: ReleaseState) {
  const temporary = join(directory, "active.tmp")
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flush: true })
  renameSync(temporary, join(directory, "active.json"))
}

export async function configForRelease(application: string) {
  if (!existsSync(containerConfigPath))
    return join(application, "config.default.ts")
  const config = join(application, "config.ts")
  if (config !== containerConfigPath) {
    const temporary = `${config}.${crypto.randomUUID()}`
    try {
      await copyFile(containerConfigPath, temporary)
      await rename(temporary, config)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  return config
}

async function output(args: string[], signal: AbortSignal) {
  const child = Bun.spawn(args, {
    env: process.env,
    signal,
    stderr: "inherit",
    stdout: "pipe",
  })
  const [text, code] = await Promise.all([child.stdout.text(), child.exited])
  if (code !== 0) throw new Error(`${args[0]} ${args[1]} failed`)
  return text.trim()
}

export async function prepareRelease(
  directory: string,
  currentRevision: string,
  signal: AbortSignal,
) {
  const platform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64"
  const digest = await output(["crane", "digest", `${image}:latest`], signal)
  if (!digestPattern.test(digest)) throw new Error("Invalid release digest")
  const reference = `${image}@${digest}`
  const verified = await Bun.spawn(
    [
      "cosign",
      "verify-attestation",
      "--type",
      "https://slsa.dev/provenance/v1",
      "--certificate-identity",
      "https://github.com/xlc/agent-fellow/.github/workflows/ci.yml@refs/heads/master",
      "--certificate-oidc-issuer",
      "https://token.actions.githubusercontent.com",
      reference,
    ],
    {
      env: { ...process.env, TUF_ROOT: join(directory, "trust") },
      signal,
      stdout: "ignore",
      stderr: "inherit",
    },
  ).exited
  if (verified !== 0) throw new Error("Could not verify the published release")

  const config = JSON.parse(
    await output(
      ["crane", "config", "--platform", platform, reference],
      signal,
    ),
  )
  const revision: unknown =
    config.config?.Labels?.["org.opencontainers.image.revision"]
  if (typeof revision !== "string" || !revisionPattern.test(revision))
    throw new Error("Invalid release revision")
  if (revision === currentRevision) return

  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staged = await mkdtemp(join(directory, "app-"))
  try {
    const archive = Bun.spawn(
      ["crane", "export", "--platform", platform, reference, "-"],
      {
        env: process.env,
        signal,
        stdout: "pipe",
        stderr: "inherit",
      },
    )
    const unpack = Bun.spawn(
      [
        "tar",
        "-xf",
        "-",
        "-C",
        staged,
        "--strip-components=2",
        "--no-same-owner",
        "opt/agent-fellow",
      ],
      {
        signal,
        stdin: archive.stdout,
        stderr: "inherit",
      },
    )
    const codes = await Promise.all([archive.exited, unpack.exited])
    if (codes.some((code) => code !== 0))
      throw new Error("Could not unpack the release")
    if (
      readFileSync(join(staged, "BUILD_REVISION"), "utf8").trim() !== revision
    )
      throw new Error("The extracted release has an unexpected revision")
    // Require the same launcher interface before switching the active release.
    if (!existsSync(join(staged, operatorModule)))
      throw new Error("This release requires a Compose image upgrade")
    await output(
      [
        process.execPath,
        "--no-env-file",
        join(staged, "scripts/operator-container.ts"),
        "check",
        "--local",
      ],
      signal,
    )
    return { directory: basename(staged), revision }
  } catch (error) {
    await rm(staged, { force: true, recursive: true })
    throw error
  }
}
