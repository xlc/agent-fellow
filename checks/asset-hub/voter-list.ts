import { z } from "zod"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const maximumScore = (1n << 64n) - 1n
const thresholdsSchema = z
  .array(z.bigint().min(0n).max(maximumScore))
  .refine((values) =>
    values.every((value, index) => value > (values[index - 1] ?? -1n)),
  )

function bagUpper(thresholds: readonly bigint[], score: bigint) {
  let left = 0
  let right = thresholds.length
  while (left < right) {
    const midpoint = Math.floor((left + right) / 2)
    if ((thresholds[midpoint] ?? maximumScore) < score) left = midpoint + 1
    else right = midpoint
  }
  return thresholds[left] ?? maximumScore
}

export const voterListIntegrity = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const { VoterList } = assetHubStorage.entries
    const nodeRows = keyedStorage(VoterList.ListNodes.resolve(runtime, codecs))
    const bagRows = keyedStorage(VoterList.ListBags.resolve(runtime, codecs))
    const nodeCounter = storageValue(
      VoterList.CounterForListNodes.resolve(runtime, codecs),
    )
    const thresholds = codecs.constant(
      runtime.installed,
      "VoterList",
      "BagThresholds",
      (value) => thresholdsSchema.parse(value),
    )
    return {
      data: {
        keys: [nodeCounter.address],
        mainTriePrefixes: [nodeRows.prefix, bagRows.prefix],
      },
      build({ storage, computed }) {
        const nodes = storage.map(nodeRows)
        const bags = storage.map(bagRows)
        const counter = storage.value(nodeCounter)
        const count = storage.sumValues(
          "stored voter nodes",
          nodeRows,
          () => 1n,
        )
        const misplaced = nodes.count(
          "voters in the wrong score bags",
          ({ score, bag_upper }) => bag_upper !== bagUpper(thresholds, score),
        )
        const topology = computed("voter bag topology", () => {
          const seen = new Set<string>()
          let brokenBags = 0
          for (const [[upper], { head, tail }] of bags.entries()) {
            let previous: string | undefined
            let next = head
            let broken = false
            while (next !== undefined && !seen.has(next)) {
              const node = nodes.get([next])
              if (!node) break
              if (
                node.id !== next ||
                node.bag_upper !== upper ||
                node.prev !== previous
              )
                broken = true
              seen.add(next)
              previous = next
              next = node.next
            }
            const validEnd =
              next === undefined && previous !== undefined && previous === tail
            if (broken || !validEnd) brokenBags++
          }
          return { brokenBags, reached: BigInt(seen.size) }
        })
        return computed("voter list integrity", () => {
          const stored = count.get()
          const { brokenBags, reached } = topology.get()
          return expect({
            wrongScoreBags: misplaced.get(),
            brokenBags,
            unreachableNodes: stored - reached,
            counterMatches: BigInt(counter.get() ?? 0) === stored,
          }).toEqual({
            wrongScoreBags: 0,
            brokenBags: 0,
            unreachableNodes: 0n,
            counterMatches: true,
          })
        })
      },
    }
  },
)
