import { expect, test } from "bun:test"
import { AccountId } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { coretime } from "../../.papi/descriptors/dist/index.js"
import * as broker from "../../checks/coretime/broker.ts"
import { coretimeGenesis } from "../../src/chain/polkadot-genesis.ts"
import { fixture, remove } from "./polkadot-fixture.ts"

const { query } = await getTypedCodecs(coretime)

test("Coretime Broker checks track bounds, ordering, and keyed region validity", async () => {
  using f = await fixture(coretimeGenesis, {
    brokerAutoRenewals: broker.brokerAutoRenewals,
    brokerRegions: broker.brokerRegions,
    brokerReservationBound: broker.brokerReservationBound,
    brokerSaleCapacity: broker.brokerSaleCapacity,
  })
  const write = f.rows(query)
  const reservation = (length: number) =>
    write(
      "Broker",
      "Reservations",
      [],
      Array.from({ length }, () => []),
    )
  const renewals = (cores: number[], next_renewal = 80) =>
    write(
      "Broker",
      "AutoRenewals",
      [],
      cores.map((core) => ({ core, task: core + 5, next_renewal })),
    )
  const sale = (sold: number, sale_index = 1) =>
    write("Broker", "SaleInfo", [], {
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
    })
  const region = (
    core: number,
    begin: number,
    mask: `0x${string}`,
    end: number,
  ) =>
    write("Broker", "Regions", [{ core, begin, mask }], {
      end,
      owner: f.address(1),
      paid: undefined,
    })
  const allCores = "0xffffffffffffffffffff" as const
  const expired = region(1, 10, allCores, 10)
  const empty = region(2, 10, "0x00000000000000000000", 11)
  const sorted = Array.from({ length: 100 }, (_, i) => i)
  f.expectOk([f.ready])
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
  f.expectOk([renewals(sorted)])
  // A sellout can rotate to an empty sale. Renewal entries advance or expire.
  f.expectOk([sale(0, 2), renewals([0, 1], 40)])
  f.expectOk([sale(1, 2), renewals([0], 50)])
  f.expectOk([sale(10, 2), remove(renewals([0]))])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("broker pays recorded claims from the configured pot after revenue arrives", async () => {
  using f = await fixture(coretimeGenesis, {
    brokerPayoutsCovered: broker.brokerPayoutsCovered,
  })
  const write = f.rows(query)
  const pot = AccountId(0).dec(
    Uint8Array.fromHex(
      "6d6f646c70792f62726f6b650000000000000000000000000000000000000000",
    ),
  )
  const potBalance = (free: bigint) =>
    write("System", "Account", [pot], {
      nonce: 0,
      consumers: 0,
      providers: 1,
      sufficients: 0,
      data: { free, reserved: 80n, frozen: 0n, flags: 0n },
    })
  const history = (timeslice: number, payout?: bigint) =>
    write("Broker", "InstaPoolHistory", [timeslice], {
      private_contributions: 8,
      system_contributions: 72,
      maybe_payout: payout,
    })
  f.expectOk([f.ready, history(1), history(2)])
  const scans = f.runner.sdk.counters.prefixScans
  expect(
    f.run([history(1, 7n), history(2, 6n), potBalance(11n)]),
  ).toMatchObject([
    {
      status: "error",
      details: { account: pot, required: "13", free: "11" },
    },
  ])
  f.expectOk([potBalance(13n)])
  f.expectOk([history(1, 4n), potBalance(10n)])
  expect(f.run([remove(potBalance(10n))])).toMatchObject([
    {
      status: "error",
      details: { account: pot, required: "10", free: "0" },
    },
  ])
  f.expectOk([remove(history(1)), remove(history(2))])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
