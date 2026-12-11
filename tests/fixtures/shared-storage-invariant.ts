import {
  defineStorageInvariant,
  storageValue,
} from "../../src/monitor/index.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"

const issuance = Symbol("issuance")

export default defineStorageInvariant(
  {
    id: "reported-issuance",
    storage: {
      [issuance]: storageValue(assetHubStorage("Balances", "TotalIssuance"), {
        fallback: 0n,
      }),
    },
  },
  (values) => ({ status: "ok", message: String(values[issuance]) }),
)
