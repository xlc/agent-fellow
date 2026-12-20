import { readFileSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"

export const serviceName = "agent-fellow"
export const containerConfigPath = "/opt/agent-fellow/config.ts"
export const repository = "xlc/agent-fellow"
export const imageRepository = `ghcr.io/${repository}`
export const updateDirectory = ".agent-fellow-update"
export const managedOverride = join(updateDirectory, "compose.json")
const ownerOverride = "compose.override.yaml"
export const composeProjectName = /^[a-z0-9][a-z0-9_-]*$/

export function bindMount(source: string, target: string) {
  if (!isAbsolute(source))
    throw new Error("Expected an absolute Compose mount path")
  return {
    type: "bind",
    source: source.replaceAll("$", () => "$$"),
    target,
    read_only: true,
    bind: { create_host_path: false },
  }
}

export function composeArguments(directory = process.cwd()) {
  const args = ["compose", "-f", "compose.yaml"]
  if (statSync(join(directory, ownerOverride), { throwIfNoEntry: false }))
    args.push("-f", ownerOverride)
  const managed = join(directory, managedOverride)
  if (statSync(managed, { throwIfNoEntry: false })) {
    const { name } = JSON.parse(readFileSync(managed, "utf8"))
    if (typeof name !== "string" || !composeProjectName.test(name))
      throw new Error("Invalid managed Compose project name")
    args.push("--project-name", name, "-f", managedOverride)
  }
  return args
}
