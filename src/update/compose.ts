import { statSync } from "node:fs"
import { isAbsolute, join } from "node:path"

export const serviceName = "agent-fellow"
export const containerConfigPath = "/opt/agent-fellow/config.ts"
const ownerOverride = "compose.override.yaml"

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
  return args
}
