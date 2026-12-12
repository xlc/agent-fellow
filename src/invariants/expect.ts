import { inspect, isDeepStrictEqual } from "node:util"
import type { CheckOutcome, Hex, JsonValue } from "../types.ts"
import type { InvariantLevel } from "./definition.ts"

const assertion = Symbol("invariant assertion")

type Context = { details?: JsonValue; fingerprint?: Hex }
type Diagnostic = Context | (() => Context)
export type Assertion = {
  readonly [assertion]: { diagnostic?: string; context?: Context }
}

function preview(value: unknown) {
  const text = inspect(value, {
    breakLength: Infinity,
    customInspect: false,
    depth: 3,
    maxArrayLength: 12,
    maxStringLength: 160,
  })
  return text.length > 500 ? `${text.slice(0, 500).toWellFormed()}…` : text
}

function numeric(value: unknown): value is number | bigint {
  return (
    typeof value === "bigint" ||
    (typeof value === "number" && !Number.isNaN(value))
  )
}

export function expect(actual: unknown) {
  function compare(
    passed: boolean,
    comparison: string,
    expected: unknown,
    context?: Diagnostic,
  ): Assertion {
    if (typeof context === "function") context = passed ? undefined : context()
    return {
      [assertion]: {
        diagnostic: passed
          ? undefined
          : `Expected ${comparison}${preview(expected)}, received ${preview(actual)}`,
        context,
      },
    }
  }
  return {
    toEqual(expected: unknown, context?: Diagnostic): Assertion {
      return compare(isDeepStrictEqual(actual, expected), "", expected, context)
    },
    toBeLessThan(expected: number | bigint, context?: Diagnostic): Assertion {
      if (!numeric(actual) || !numeric(expected))
        throw new TypeError(
          "Expected numeric operands for a less-than assertion",
        )
      return compare(actual < expected, "less than ", expected, context)
    },
    toBeLessThanOrEqual(
      expected: number | bigint,
      context?: Diagnostic,
    ): Assertion {
      if (!numeric(actual) || !numeric(expected))
        throw new TypeError(
          "Expected numeric operands for a less-than-or-equal assertion",
        )
      return compare(actual <= expected, "at most ", expected, context)
    },
  }
}

export function assertionOutcome(
  level: InvariantLevel,
  result: Assertion,
): Extract<CheckOutcome, { kind: "evaluated" }> {
  const value = result?.[assertion]
  if (!value) throw new TypeError("An invariant must return one assertion")
  const { diagnostic, context } = value
  const details =
    context?.details === undefined ? {} : { details: context.details }
  if (diagnostic === undefined)
    return { kind: "evaluated", status: "ok", ...details }
  return {
    kind: "evaluated",
    status: level,
    message: diagnostic,
    ...(context?.fingerprint === undefined
      ? {}
      : { fingerprint: context.fingerprint }),
    ...details,
  }
}
