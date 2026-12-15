import { expect, test } from "bun:test"
import { AccountId } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { coretime } from "../../.papi/descriptors/dist/index.js"
import * as broker from "../../checks/coretime/broker.ts"
import { coretimeV271CodeHash } from "../../checks/shared/reference-runtimes.ts"
import { coretimeGenesis } from "../../src/chain/polkadot-genesis.ts"
import { fixture, ok, remove } from "./polkadot-fixture.ts"

test("Coretime Broker checks track bounds, ordering, and keyed region validity", async () => {
  using f = await fixture(coretimeGenesis, {
    brokerAutoRenewals: broker.brokerAutoRenewals,
    brokerRegions: broker.brokerRegions,
    brokerReservationBound: broker.brokerReservationBound,
    brokerSaleCapacity: broker.brokerSaleCapacity,
  })
  const { query } = await getTypedCodecs(coretime)
  const reservation = (length: number) =>
    f.row(
      f.key("Broker", "Reservations"),
      query.Broker.Reservations.value.enc(Array.from({ length }, () => [])),
    )
  const renewals = (cores: number[], next_renewal = 80) =>
    f.row(
      f.key("Broker", "AutoRenewals"),
      query.Broker.AutoRenewals.value.enc(
        cores.map((core) => ({ core, task: core + 5, next_renewal })),
      ),
    )
  const sale = (sold: number, sale_index = 1) =>
    f.row(
      f.key("Broker", "SaleInfo"),
      query.Broker.SaleInfo.value.enc({
        sale_start: 1,
        leadin_length: 4,
        end_price: 1n,
        region_begin: 20 + 10 * sale_index,
        region_end: 30 + 10 * sale_index,
        ideal_cores_sold: 10,
        cores_offered: 10,
        first_core: 0,
        sellout_price: undefined,
        cores_sold: sold,
        sale_index,
      }),
    )
  const region = (
    core: number,
    begin: number,
    mask: `0x${string}`,
    end: number,
  ) =>
    f.row(
      f.key("Broker", "Regions", { core, begin, mask }),
      query.Broker.Regions.value.enc({
        end,
        owner: f.address(1),
        paid: undefined,
      }),
    )
  const allCores = "0xffffffffffffffffffff" as const
  const expired = region(1, 10, allCores, 10)
  const empty = region(2, 10, "0x00000000000000000000", 11)
  const sorted = Array.from({ length: 100 }, (_, i) => i)
  expect(f.run([f.ready])).toEqual(Array(4).fill(ok))
  expect(
    f.run([
      reservation(51),
      renewals([...sorted, 100]),
      sale(11),
      expired,
      empty,
    ]),
  ).toMatchSnapshot("out-of-bounds reservations, renewals, sale and regions")
  const scans = f.runner.sdk.counters.prefixScans
  expect(
    f.run([
      reservation(50),
      renewals([2, 1]),
      sale(10),
      region(1, 10, allCores, 11),
      remove(empty),
    ]),
  ).toMatchSnapshot("misordered renewals")
  expect(f.run([renewals(sorted)])).toEqual(Array(4).fill(ok))
  // A sellout can rotate to an empty sale. Renewal entries advance or expire.
  expect(f.run([sale(0, 2), renewals([0, 1], 40)])).toEqual(Array(4).fill(ok))
  expect(f.run([sale(1, 2), renewals([0], 50)])).toEqual(Array(4).fill(ok))
  expect(f.run([sale(10, 2), remove(renewals([0]))])).toEqual(Array(4).fill(ok))
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("broker pays recorded claims from the configured pot after revenue arrives", async () => {
  using f = await fixture(coretimeGenesis, {
    brokerPayoutsCovered: broker.brokerPayoutsCovered,
  })
  const runtime = f.withCodeHash(coretimeV271CodeHash)
  const { query } = await getTypedCodecs(coretime)
  const pot = AccountId(0).dec(
    Uint8Array.fromHex(
      "6d6f646c70792f62726f6b650000000000000000000000000000000000000000",
    ),
  )
  const potBalance = (free: bigint) =>
    f.row(
      f.key("System", "Account", pot),
      query.System.Account.value.enc({
        nonce: 0,
        consumers: 0,
        providers: 1,
        sufficients: 0,
        data: { free, reserved: 80n, frozen: 0n, flags: 0n },
      }),
    )
  const history = (timeslice: number, payout?: bigint) =>
    f.row(
      f.key("Broker", "InstaPoolHistory", timeslice),
      query.Broker.InstaPoolHistory.value.enc({
        private_contributions: 8,
        system_contributions: 72,
        maybe_payout: payout,
      }),
    )
  expect(f.run([f.ready, history(1), history(2)], runtime)).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  expect(
    f.run([history(1, 7n), history(2, 6n), potBalance(11n)], runtime),
  ).toMatchObject([
    {
      status: "error",
      details: { account: pot, required: "13", free: "11" },
    },
  ])
  expect(f.run([potBalance(13n)], runtime)).toEqual([ok])
  expect(f.run([history(1, 4n), potBalance(10n)], runtime)).toEqual([ok])
  expect(f.run([remove(potBalance(10n))], runtime)).toMatchObject([
    {
      status: "error",
      details: { account: pot, required: "10", free: "0" },
    },
  ])
  expect(f.run([remove(history(1)), remove(history(2))], runtime)).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
