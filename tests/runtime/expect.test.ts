import { expect, test } from "bun:test"
import {
  assertionOutcome,
  expect as invariantExpect,
} from "../../src/invariants/expect.ts"

test("an invariant result accepts exactly one assertion", () => {
  const pass = invariantExpect(1).toEqual(1)
  const failure = invariantExpect(1).toEqual(0)
  expect(() => {
    // @ts-expect-error Each invariant returns one assertion result.
    assertionOutcome("error", [pass, failure])
  }).toThrowErrorMatchingSnapshot()
})

test("invariant equality compares decoded values and reports differing amounts", () => {
  expect(
    assertionOutcome(
      "error",
      invariantExpect({ free: 2n }).toEqual({ free: 2n }),
    ),
  ).toMatchSnapshot("matching values")
  const finding = invariantExpect(2n ** 100n).toEqual(2n)
  expect(assertionOutcome("error", finding)).toMatchSnapshot("differing values")
})

test("large assertion diagnostics keep previews of both values", () => {
  const actual = Array.from({ length: 12 }, () => "a".repeat(160))
  const expected = Array.from({ length: 12 }, () => "b".repeat(160))
  const message =
    assertionOutcome("error", invariantExpect(actual).toEqual(expected))
      .message ?? ""
  expect(message).toMatchSnapshot()
  expect(message.length).toBeLessThan(1200)
})

test("numeric assertions reject invalid operands", () => {
  expect(() =>
    invariantExpect(Number.NaN).toBeLessThan(1),
  ).toThrowErrorMatchingSnapshot("NaN operand")
  expect(() => {
    // @ts-expect-error Modules can bypass static types, but assertions must remain numeric.
    invariantExpect(1).toBeLessThan("2")
  }).toThrowErrorMatchingSnapshot("string operand")
})

test("assertions compute lazy diagnostics only on failure", () => {
  let produced = 0
  const details = () => ({ details: { count: ++produced } })
  expect(
    assertionOutcome("error", invariantExpect(1).toBeLessThan(2, details)),
  ).toMatchSnapshot("passing bound")
  expect(produced).toBe(0)
  expect(
    assertionOutcome("error", invariantExpect(2).toBeLessThan(2, details)),
  ).toMatchSnapshot("failing bound")
  expect(produced).toBe(1)
})
