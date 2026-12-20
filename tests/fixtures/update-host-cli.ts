import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { managedOverride } from "../../src/update/compose.ts"
import { imageRepository, serviceName } from "../../src/update/protocol.ts"

const executable = process.env.UPDATE_FIXTURE_CLI
const args = process.argv.slice(2)
appendFileSync("calls.jsonl", `${JSON.stringify([executable, ...args])}\n`)

function read(path: string) {
  return JSON.parse(readFileSync(path, "utf8"))
}

const current = read("running.json")
const candidate = read("candidate.json")
const regular = "a".repeat(64)
const oneOff = "b".repeat(64)
const reference = (image: { digest: string }) =>
  `${imageRepository}@${image.digest}`
if (executable === "gh") {
  const uri = args[2]
  if (
    uri !== `oci://${reference(current)}` &&
    uri !== `oci://${reference(candidate)}`
  )
    process.exit(1)
} else if (args[0] === "compose" && args.includes("ps")) {
  if (args.includes("--all")) console.log([regular, oneOff].join("\n"))
  else if (current.status !== "exited") console.log(regular)
} else if (args[0] === "inspect") {
  for (const id of args.slice(3))
    console.log(
      JSON.stringify({
        Id: id,
        Image: current.id,
        State: { Status: current.status ?? "running" },
        Config: {
          Image: reference(current),
          Labels: {
            "com.docker.compose.project": "test-project",
            "com.docker.compose.oneoff": id === oneOff ? "True" : "False",
            "io.agent-fellow.update-attempt": current.attempt,
          },
        },
        Mounts: [
          {
            Type: "volume",
            Name: "test-agent-volume",
            Source: "/volume",
            Destination: "/var/lib/agent-fellow",
          },
        ],
      }),
    )
} else if (args[0] === "buildx") {
  console.log(JSON.stringify({ digest: candidate.digest }))
} else if (args[0] === "pull" && args[1] === reference(candidate)) {
  if (candidate.rejectPull) process.exit(1)
  if (candidate.stopDuringPull)
    writeFileSync(
      "running.json",
      JSON.stringify({ ...current, status: "exited" }),
    )
} else if (args[0] === "image") {
  const selected = args.at(-1) === current.id ? current : candidate
  console.log(
    JSON.stringify({
      Id: selected.id,
      RepoDigests: [reference(selected)],
      Config: {
        Labels: { "org.opencontainers.image.revision": selected.revision },
      },
    }),
  )
} else if (
  args[0] === "compose" &&
  args.includes("up") &&
  args.at(-1) === serviceName
) {
  const override = read(managedOverride)
  if (override.services[serviceName].image !== reference(candidate))
    process.exit(1)
  writeFileSync(
    "running.json",
    JSON.stringify({
      ...candidate,
      attempt:
        override.services[serviceName].labels["io.agent-fellow.update-attempt"],
      status: "exited",
    }),
  )
  process.exit(1)
} else process.exit(1)
