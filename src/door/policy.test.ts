import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { AccountQuota } from "../balance/index.ts"
import {
  judge,
  parseDoorPolicy,
  parseRunMinutes,
  type AccountPolicy,
} from "./policy.ts"

const NOW = 1_800_000_000
const lent: AccountPolicy = {
  enabled: true,
  limit5h: 0.85,
  limit7d: 0.85,
  paidExtra: false,
  paidExtraDailyMaxUsd: 0,
}
const verdict = (
  q: Partial<AccountQuota> | undefined,
  policy: Partial<AccountPolicy> = {},
  maxUsage?: { "5h"?: number; "7d"?: number },
) =>
  judge(
    { source: "a", id: "a" },
    { ...lent, ...policy },
    q ? { a: { observedAt: NOW, ...q } } : {},
    { accountIds: maxUsage ? { a: { maxUsage } } : {} } as never,
    "claude-opus-4-5",
    NOW,
  )
const use = (five: number, week = 0.1) => ({
  fiveHour: { utilization: five, resetsAt: NOW + 100 },
  sevenDay: { utilization: week, resetsAt: NOW + 5000 },
})

describe("door policy config", () => {
  it("lends nothing by default, and defaults to 85% without paid extra", () => {
    assert.deepEqual(parseDoorPolicy(undefined), {})
    assert.deepEqual(parseDoorPolicy({ accounts: { a: {} } }), {
      a: { ...lent, enabled: false },
    })
  })

  it("reads percentages and ratios", () => {
    const p = parseDoorPolicy({
      accounts: { a: { enabled: true, limit5h: "70%", limit7d: 0.5 } },
    })
    assert.equal(p.a?.limit5h, 0.7)
    assert.equal(p.a?.limit7d, 0.5)
  })

  it("reads the length of a run, and refuses one that is no time", () => {
    assert.equal(parseRunMinutes({}), undefined)
    assert.equal(parseRunMinutes({ runMinutes: 90 }), 90)
    for (const bad of [0, -1, 1441, Number.NaN, "90", null]) {
      assert.throws(
        () => parseRunMinutes({ runMinutes: bad }),
        /door\.runMinutes/,
      )
    }
  })

  it("refuses paid extra without a daily maximum", () => {
    assert.throws(
      () => parseDoorPolicy({ accounts: { a: { paidExtra: true } } }),
      /door\.accounts\.a: .*paidExtraDailyMaxUsd/,
    )
  })

  for (const [name, bad] of Object.entries({
    "an unknown setting": { limit5: 0.5 },
    "a limit of 0": { limit5h: 0 },
    "a limit above 100%": { limit7d: "120%" },
    "a limit that is no number": { limit7d: "lots" },
    "a flag that is no flag": { enabled: "yes" },
    "a negative maximum": { paidExtraDailyMaxUsd: -1 },
  })) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseDoorPolicy({ accounts: { a: bad } }), /door\./)
    })
  }
})

describe("judge", () => {
  it("serves at 84.9% and not at 85%, on either window", () => {
    assert.equal(verdict(use(0.849)).use, "free")
    assert.deepEqual(verdict(use(0.85)), {
      use: "no",
      why: "limit",
      until: NOW + 100,
    })
    assert.equal(verdict(use(0.1, 0.849)).use, "free")
    assert.deepEqual(verdict(use(0.1, 0.85)), {
      use: "no",
      why: "limit",
      until: NOW + 5000,
    })
  })

  it("waits for the later window when both are over", () => {
    assert.deepEqual(verdict(use(0.9, 0.9)), {
      use: "no",
      why: "limit",
      until: NOW + 5000,
    })
  })

  it("takes unknown, half-known, old and reset readings as not available", () => {
    const unknown = { use: "no", why: "unknown" }
    assert.deepEqual(verdict(undefined), unknown)
    assert.deepEqual(verdict({ fiveHour: use(0.1).fiveHour }), unknown)
    assert.deepEqual(verdict({ ...use(0.1), observedAt: NOW - 3601 }), unknown)
    assert.deepEqual(
      verdict({
        ...use(0.1),
        fiveHour: { utilization: 0.1, resetsAt: NOW - 1 },
      }),
      unknown,
    )
  })

  it("keeps to the operator's own ceiling when that is lower", () => {
    assert.equal(verdict(use(0.6), {}, { "5h": 0.5 }).use, "no")
    assert.equal(verdict(use(0.6), {}, { "5h": 0.95 }).use, "free")
  })

  it("keeps to a weekly cap of the model asked for, not of another", () => {
    const cap = (model: string) => ({
      ...use(0.1),
      limits: [
        { kind: "weekly_scoped", percent: 90, model, resetsAt: NOW + 9 },
      ],
    })
    assert.equal(verdict(cap("Opus") as never).use, "no")
    assert.equal(verdict(cap("Sonnet") as never).use, "free")
  })

  it("pays only where allowed, and only once a window is spent", () => {
    const extra = { enabled: true, capReached: false }
    const paid = { paidExtra: true, paidExtraDailyMaxUsd: 5 }
    assert.equal(verdict({ ...use(1), extra } as never).use, "no")
    assert.equal(verdict({ ...use(0.9), extra } as never, paid).use, "no")
    assert.equal(verdict({ ...use(1), extra } as never, paid).use, "paid")
    assert.equal(verdict(use(1), paid).use, "no")
  })
})
