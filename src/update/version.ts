import { readFileSync } from "node:fs"
import packageInfo from "../../package.json"

export const revisionPattern = /^[0-9a-f]{40}$/

// The image carries this file in its read-only application directory.
const revisionPath = new URL("../../BUILD_REVISION", import.meta.url)
function installedRevision() {
  try {
    const revision = readFileSync(revisionPath, "utf8").trim()
    if (revisionPattern.test(revision)) return revision
  } catch {}
}

export const buildRevision = installedRevision()
export const buildVersion = buildRevision
  ? `${packageInfo.version}+${buildRevision.slice(0, 12)}`
  : `${packageInfo.version} (development build)`
