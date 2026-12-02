import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  awRows,
  breakEven,
  burnPerDay,
  calibrate,
  rotation,
  runway,
  type AwAccount,
  type AwSample,
} from "./aw.ts"

const H = 3_600_000
const now = 1_800_000_000_000
// One output token weighs 5, so 1 output token = 5 weighted.
const s = (
  account: string,
  hoursAgo: number,
  u7: number,
  output = 0,
): AwSample => ({
  account,
  at: now - hoursAgo * H,
  u7,
  output,
})

describe("calibrate", () => {
  it("is weighted tokens in buckets where u7 rose over the sum of the rises", () => {
    // Two rises of 0.01 carrying 100 and 300 output tokens: 2000 weighted per 0.02 => 100000 per AW.
    const xs = [s("a", 4, 0.1), s("a", 3, 0.11, 100), s("a", 2, 0.12, 300)]
    assert.ok(Math.abs(calibrate(xs, now)! - 100_000) < 1e-6)
  })

  it("pools accounts, counts flat buckets, drops falls and jumps", () => {
    const xs = [
      s("a", 5, 0.5),
      s("a", 4, 0.5, 10), // flat: tokens count, rise 0
      s("a", 3, 0.51, 10),
      s("a", 2, 0.0, 999), // window turned over
      s("a", 1, 0.6, 999), // jump of 0.6: a gap, not use
      s("b", 3, 0.2),
      s("b", 2, 0.21, 20),
    ]
    // 40 output tokens = 200 weighted, over rises of 0.01 + 0.01
    assert.ok(Math.abs(calibrate(xs, now)! - 10_000) < 1e-6)
  })

  it("is undefined before any u7 has moved, and ignores rows older than 7 days", () => {
    assert.equal(
      calibrate([s("a", 2, 0.5, 10), s("a", 1, 0.5, 10)], now),
      undefined,
    )
    assert.equal(
      calibrate([s("a", 300, 0.1), s("a", 299, 0.11, 10)], now),
      undefined,
    )
  })
})

describe("burnPerDay", () => {
  it("converts the window's tokens to AW per day", () => {
    const xs = [s("a", 1, 0, 1000), s("a", 10, 0, 1000)] // 5000 weighted each
    assert.equal(burnPerDay(xs, now, 6, 10_000), 5000 / 10_000 / (6 / 24))
    assert.equal(burnPerDay(xs, now, 24, 10_000), 1)
  })
})

const acct = (
  name: string,
  u7: number,
  inH?: number,
  over: Partial<AwAccount> = {},
): AwAccount => ({
  name,
  u7,
  resetsAt: inH === undefined ? undefined : (now + inH * H) / 1000,
  inRotation: true,
  ...over,
})

describe("rotation", () => {
  it("counts room on usable accounts, refills of exhausted ones, and the next usable reset", () => {
    const r = rotation(
      [
        acct("a", 0.5, 131),
        acct("b", 0.63, 140),
        acct("c", 1, 31),
        acct("d", 1, 17),
        acct("e", 0.1, 10, { expired: true }),
        acct("f", 0, 5, { inRotation: false }),
      ],
      now,
    )
    assert.ok(Math.abs(r.room - 0.87) < 1e-9)
    assert.deepEqual(r.refills, [17, 31])
    assert.equal(r.horizon, 131)
  })

  it("reads a window that has already reset as empty", () => {
    const r = rotation([acct("a", 0.9, -2), acct("b", 1, -2)], now)
    assert.equal(r.room, 2)
    assert.deepEqual(r.refills, [])
  })
})

// The operator's own figures for one day: room 1.87 AW, refills at 17h and 31h, horizon 131h, 24h burn 1.25.
const rot = { room: 1.87, refills: [17, 31], horizon: 131 }

describe("runway and break-even", () => {
  it("steps through each refill", () => {
    const h = runway(rot, 1.25)
    assert.ok(Math.abs(h - 74.3) < 0.1, `runway ${h}`)
  })

  it("is empty at once with no room, and unbounded with no burn", () => {
    assert.equal(runway({ room: 0, refills: [], horizon: 10 }, 1), 0)
    assert.equal(runway(rot, 0), Infinity)
  })

  it("runs out before a refill when the burn is high", () => {
    assert.equal(runway({ room: 1, refills: [100] }, 24), 1) // 1 AW/h empties 1 AW in 1 h
  })

  it("is the tightest supply over time, here the horizon", () => {
    const e = breakEven(rot)!
    assert.ok(Math.abs(e - 0.709) < 0.001, `break-even ${e}`)
    assert.ok(Math.round((e / 1.25 - 1) * 100) === -43)
  })

  it("is bound by an early refill when the early supply is thin", () => {
    // 0.1 AW now, a refill at 10h, horizon 100h: by 10h only 0.1 AW is there.
    assert.equal(
      breakEven({ room: 0.1, refills: [10], horizon: 100 }),
      0.1 / (10 / 24),
    )
    assert.equal(breakEven({ room: 1, refills: [] }), undefined)
  })
})

describe("awRows", () => {
  const samples: AwSample[] = [
    s("a", 30, 0.1),
    s("a", 29, 0.11, 2000), // 10000 weighted per 0.01 => 1_000_000 per AW
  ]
  const accts = [
    acct("a", 0.5, 100),
    acct("alt", 0, undefined, { inRotation: false }),
  ]

  it("shows burn, room, runway, break-even and the spare, red when it will not last", () => {
    const burn = [...samples, s("a", 1, 0.5, 1_000_000)] // 5M weighted in 24h = 5 AW/day
    const { rows, note } = awRows(burn, accts, now)
    const by = Object.fromEntries(rows.map((r) => [r.label, r]))
    assert.match(by.burn!.value, /^20\.00 6h 5\.00 24h/)
    assert.equal(by.room!.value, "0.5 AW")
    assert.equal(by.runway!.level, "critical")
    assert.match(by.runway!.value, /^2h < 100h \(-98h\)$/)
    assert.match(by["break-even"]!.value, /-\d+%/)
    assert.equal(by.spare!.value, "alt 0% (+1.0 AW)")
    assert.match(note!, /^\(1 AW ≈ \$/)
  })

  it("says calibrating with no u7 movement", () => {
    assert.equal(awRows([], accts, now).rows[0]!.value, "calibrating")
  })
})
