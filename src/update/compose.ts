import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { updateDirectory } from "./protocol.ts"

export const managedOverride = join(updateDirectory, "compose.json")
export const ownerOverride = "compose.override.yaml"

export function composeArguments(directory = process.cwd()) {
  const args = ["compose", "-f", "compose.yaml"]
  if (statSync(join(directory, ownerOverride), { throwIfNoEntry: false }))
    args.push("-f", ownerOverride)
  const managed = join(directory, managedOverride)
  if (statSync(managed, { throwIfNoEntry: false })) {
    const { name } = JSON.parse(readFileSync(managed, "utf8"))
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(name))
      throw new Error("Invalid managed Compose project name")
    args.push("--project-name", name, "-f", managedOverride)
  }
  return args
}
