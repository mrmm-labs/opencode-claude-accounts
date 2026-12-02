import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { describe, it } from "node:test"

import { burn, burnRows, scanBurn, type BurnRow } from "./burn.ts"

// 12:00 local on an ordinary day: today has run 12 hours.
const now = new Date(2026, 11, 2, 12, 0).getTime()
const row = (ago: number, p: Partial<BurnRow>): BurnRow => ({
  ago,
  steps: 0,
  cost: 0,
  ctx: 0,
  steps2: 0,
  cost2: 0,
  ctx2: 0,
  ...p,
})
// Each of the 7 prior days: $400 in full, $200 by noon, 100 steps by noon, 90k context per step.
const prior = Array.from({ length: 7 }, (_, i) =>
  row(i + 1, {
    cost: 400,
    cost2: 200,
    steps: 200,
    steps2: 100,
    ctx: 18e6,
    ctx2: 9e6,
  }),
)

describe("burn", () => {
  it("sets today against the same hours and projects the day", () => {
    const b = burn(
      [row(0, { cost: 250, steps: 125, ctx: 12.5e6 }), ...prior],
      now,
    )
    assert.equal(b.pace, 1.25)
    assert.equal(b.avgDay, 400)
    assert.equal(b.projected, 500)
    assert.equal(b.stepCost, 2)
    assert.equal(b.stepCost7, 2)
    assert.equal(b.ctx, 100_000)
    assert.equal(b.ctx7, 90_000)
    assert.equal(b.stepsHour, 125 / 12)
    assert.equal(b.stepsHour7, 100 / 12)
  })

  it("is green at or under the target and red above it", () => {
    const at = (cost: number) =>
      burnRows(burn([row(0, { cost, steps: 1 }), ...prior], now), 447)[0]!
    assert.equal(at(223.5).tone, "good") // projects exactly $447
    assert.equal(at(223.5).level, undefined)
    assert.equal(at(224).level, "critical")
  })

  it("makes no claim before an hour of data or with no history", () => {
    assert.equal(
      burn(
        [row(0, { cost: 5 }), ...prior],
        new Date(2026, 11, 2, 0, 30).getTime(),
      ).pace,
      undefined,
    )
    const b = burn([row(0, { cost: 5, steps: 1 })], now)
    assert.equal(b.projected, undefined)
    assert.equal(burnRows(b)[1]!.value, "too early")
    assert.equal(burnRows(b)[0]!.tone, undefined)
  })

  it("warns when the context per step is over the target", () => {
    const b = burn([row(0, { cost: 1, steps: 1, ctx: 100_001 }), ...prior], now)
    assert.equal(burnRows(b)[4]!.level, "warn")
  })
})

describe("scanBurn", () => {
  it("groups one statement by day and cuts at the same time of day", () => {
    const d = new DatabaseSync(":memory:")
    d.exec(
      "create table session_message (session_id text, type text, time_created int, data text)",
    )
    const ins = d.prepare("insert into session_message values ('s', ?, ?, ?)")
    const step = (type: string, at: number, cost: number) =>
      ins.run(
        type,
        at,
        JSON.stringify({
          cost,
          tokens: { input: 1, output: 9, cache: { read: 10, write: 4 } },
        }),
      )
    const H = 3_600_000
    step("assistant", now - 2 * H, 1) // today
    step("assistant", now - 24 * H - 2 * H, 2) // yesterday, before the cut
    step("assistant", now - 24 * H + 6 * H, 4) // yesterday, after the cut: in the day, not in the cut
    step("user", now - H, 99) // not a step
    step("assistant", now - 9 * 24 * H, 99) // outside the window
    const b = scanBurn((sql) => d.prepare(sql).all(), now)!
    assert.equal(b.cost, 1)
    assert.equal(b.avgDay, 6 / 7)
    assert.equal(b.pace, 1 / (2 / 7))
    assert.equal(b.ctx, 15) // input + cache read + cache write
    assert.equal(b.stepCost7, 2)
  })

  it("answers undefined when the store has no such table", () => {
    const d = new DatabaseSync(":memory:")
    assert.equal(
      scanBurn((sql) => d.prepare(sql).all(), now),
      undefined,
    )
  })
})
