import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { containerConfigPath } from "../src/update/compose.ts"
import {
  configForRelease,
  operatorModule,
  readRelease,
  releaseDirectory,
} from "../src/update/release.ts"
import { buildRevision } from "../src/update/version.ts"

try {
  const bundled = dirname(import.meta.dir)
  const imageRevision =
    bundled === dirname(containerConfigPath) ? buildRevision : undefined
  const active = imageRevision
    ? readRelease(releaseDirectory, imageRevision)
    : undefined
  const application = active
    ? join(releaseDirectory, active.directory)
    : bundled
  const operator: typeof import("../src/operator/container.ts") = await import(
    pathToFileURL(join(application, operatorModule)).href
  )
  process.exitCode = await operator.runOperator(
    process.argv.slice(2),
    await configForRelease(application),
    imageRevision,
  )
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Operator command failed.",
  )
  process.exitCode = 1
}
