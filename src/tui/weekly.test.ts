import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { Slot } from "./forecast.ts"
import {
  weekExhaust,
  weekHorizon,
  weeklyAccount,
  WEEK_STEP_S,
} from "./weekly.ts"

const NOW = 1_800_000_000
const DAY = 86_400
const slot = (over: Partial<Slot> = {}): Slot => ({
  used: 0.5,
  resetsAt: NOW + 2 * DAY,
  period: 7 * DAY,
  blocked: false,
  ...over,
})

describe("weekHorizon", () => {
  it("is the latest weekly reset, within an hour and a week", () => {
    assert.equal(
      weekHorizon([slot(), slot({ resetsAt: NOW + 3 * DAY })], NOW),
      NOW + 3 * DAY,
    )
    assert.equal(weekHorizon([slot({ resetsAt: NOW + 60 })], NOW), NOW + 3600)
    assert.equal(
      weekHorizon([slot({ resetsAt: NOW + 30 * DAY })], NOW),
      NOW + 7 * DAY,
    )
    assert.equal(weekHorizon([], NOW), NOW + 3600)
  })
})

describe("weekExhaust", () => {
  const same = [1, 1, 1]

  it("finds when the room runs out at the pool's weekly pace", () => {
    const t = weekExhaust(
      [slot({ resetsAt: undefined })],
      0.01,
      same,
      NOW,
      NOW + 3 * DAY,
    )
    for (const x of t)
      assert.ok(Math.abs(x - NOW - 50 * 3600) <= WEEK_STEP_S, `${x - NOW}`)
  })

  it("lasts to the reset, and Infinity says so", () => {
    const t = weekExhaust([slot()], 0.001, same, NOW, NOW + 2 * DAY)
    assert.deepEqual(t, [Infinity, Infinity, Infinity])
  })

  it("scales outside burn per step to the coarser clock", () => {
    // 0.05 per 5-minute step is 0.6 per hour: the other half of the window is gone in under an hour
    const t = weekExhaust(
      [slot({ outsidePerStep: 0.05 })],
      0.01,
      [1],
      NOW,
      NOW + DAY,
    )
    assert.ok(t[0]! - NOW <= 2 * 3600, `${t[0]! - NOW}`)
  })

  it("counts a burst only until it ends", () => {
    const small = weekExhaust([slot()], 0, [1], NOW, NOW + DAY, {
      pace: 0.01,
      until: NOW + 5 * 3600,
    })
    assert.deepEqual(small, [Infinity])
    const big = weekExhaust([slot()], 0, [1], NOW, NOW + DAY, {
      pace: 0.2,
      until: NOW + 5 * 3600,
    })
    assert.ok(big[0]! - NOW <= 5 * 3600)
  })

  it("gives the same answer twice", () => {
    const a = weekExhaust([slot()], 0.01, [0.8, 1, 1.2], NOW, NOW + 2 * DAY)
    assert.deepEqual(
      a,
      weekExhaust([slot()], 0.01, [0.8, 1, 1.2], NOW, NOW + 2 * DAY),
    )
  })
})

describe("weeklyAccount", () => {
  it("runs out before its reset at the attributed plus outside rate", () => {
    const a = weeklyAccount(slot({ used: 0.93 }), "a", 0.003, 0.002, NOW)
    assert.equal(a.runsOutAt, NOW + (0.07 / 0.005) * 3600)
    assert.equal(a.used, 0.93)
    assert.equal(a.resetsAt, NOW + 2 * DAY)
  })

  it("lasts when the reset comes first, or when nothing burns", () => {
    assert.equal(
      weeklyAccount(slot({ used: 0.5 }), "a", 0.001, 0, NOW).runsOutAt,
      undefined,
    )
    assert.equal(
      weeklyAccount(slot({ used: 0.5 }), "a", 0, 0, NOW).runsOutAt,
      undefined,
    )
  })

  it("an account at its ceiling is out now", () => {
    const a = weeklyAccount(slot({ used: 1 }), "a", 0, 0, NOW)
    assert.equal(a.runsOutAt, NOW)
  })

  it("keeps a missing reset missing", () => {
    const { resetsAt: _drop, ...bare } = slot()
    assert.equal("resetsAt" in weeklyAccount(bare, "a", 0.1, 0, NOW), false)
  })
})
