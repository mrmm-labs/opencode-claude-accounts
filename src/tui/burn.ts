/**
 * The burn KPI: what every session spent today, against the same hours of the previous 7 days.
 *
 * Why the same hours: a day's total is only comparable at the end of it. Today's spend so far
 * is set against what the last 7 days had spent by this time of day, and the ratio scales
 * their full-day average into a projection for today, which is what the daily target is
 * checked against.
 *
 * One aggregate statement does the grouping (`ago` = days back from today, 0..7); this file
 * only adds up its handful of rows. The caller owns the database handle, as in store.ts.
 */

import { si, type Row } from "./tokens.ts"

export const BURN_TARGET_DAILY = 447
export const BURN_TARGET_CTX = 100_000
const DAY = 86_400_000

/** One day's steps (assistant messages): in full, and up to the time of day `now` is. */
export type BurnRow = {
  ago: number
  steps: number
  cost: number
  ctx: number
  steps2: number
  cost2: number
  ctx2: number
}

export type Burn = {
  cost: number
  /** Share of the 7-day pace at this hour, or undefined while it is too early to say. */
  pace?: number
  projected?: number
  avgDay: number
  stepCost: number
  stepCost7: number
  ctx: number
  ctx7: number
  stepsHour: number
  stepsHour7: number
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const per = (a: number, b: number) => (b > 0 ? a / b : 0)

/** Context per step is input + cache read + cache write. Numbers are inlined: bound names differ between bun:sqlite and node:sqlite. */
export function burnSql(now: number): string {
  const t0 = new Date(now).setHours(0, 0, 0, 0)
  const e = Math.trunc(now - t0)
  return (
    `select ago, count(*) as steps, sum(c) as cost, sum(x) as ctx, sum(o < ${e}) as steps2, ` +
    `sum(case when o < ${e} then c else 0 end) as cost2, sum(case when o < ${e} then x else 0 end) as ctx2 from (` +
    `select (${t0} + ${DAY - 1} - time_created) / ${DAY} as ago, ((time_created - ${t0}) % ${DAY} + ${DAY}) % ${DAY} as o, ` +
    "coalesce(json_extract(data,'$.cost'),0) as c, coalesce(json_extract(data,'$.tokens.input'),0) + " +
    "coalesce(json_extract(data,'$.tokens.cache.read'),0) + coalesce(json_extract(data,'$.tokens.cache.write'),0) as x " +
    `from session_message where type = 'assistant' and time_created >= ${t0 - 7 * DAY}) group by ago`
  )
}

export function scanBurn(
  all: (sql: string) => unknown[],
  now: number,
): Burn | undefined {
  try {
    return burn(all(burnSql(now)) as BurnRow[], now)
  } catch {
    return undefined // no session_message table: this store has no OpenCode 2 turns
  }
}

// shortcut: a prior day is now - k*24h, which is an hour off on the two days a year the clock changes; use calendar days if it matters.
export function burn(rows: BurnRow[], now: number): Burn {
  const hours = (now - new Date(now).setHours(0, 0, 0, 0)) / 3_600_000
  const today = rows.find((r) => r.ago === 0)
  const prior = rows.filter((r) => r.ago >= 1 && r.ago <= 7)
  const sum = (f: (r: BurnRow) => number) =>
    prior.reduce((s, r) => s + n(f(r)), 0)
  const cost = n(today?.cost)
  const steps = n(today?.steps)
  const avgDay = sum((r) => r.cost) / 7
  const same = sum((r) => r.cost2) / 7
  const early = same <= 0 || hours < 1
  return {
    cost,
    avgDay,
    ...(early ? {} : { pace: cost / same, projected: (cost * avgDay) / same }),
    stepCost: per(cost, steps),
    stepCost7: per(
      sum((r) => r.cost2),
      sum((r) => r.steps2),
    ),
    ctx: per(n(today?.ctx), steps),
    ctx7: per(
      sum((r) => r.ctx2),
      sum((r) => r.steps2),
    ),
    stepsHour: per(steps, hours),
    stepsHour7: per(sum((r) => r.steps2) / 7, hours),
  }
}

const usd = (v: number) => `${v.toFixed(2)}`

export function burnRows(
  b: Burn,
  target = BURN_TARGET_DAILY,
  ctxTarget = BURN_TARGET_CTX,
): Row[] {
  const over = b.projected !== undefined && b.projected > target
  return [
    {
      label: "today",
      value: `$${b.cost.toFixed(0)} · ${b.pace === undefined ? "pace n/a" : `${Math.round(b.pace * 100)}% pace`}`,
      ...(b.projected === undefined
        ? {}
        : over
          ? { level: "critical" as const }
          : { tone: "good" as const }),
    },
    {
      label: "projected",
      value:
        b.projected === undefined
          ? "too early"
          : `$${b.projected.toFixed(0)} of $${target}/day`,
    },
    { label: "7d avg", value: `$${b.avgDay.toFixed(0)}/day` },
    { label: "$/step", value: `${usd(b.stepCost)} · 7d ${usd(b.stepCost7)}` },
    {
      label: "ctx/step",
      value: `${si(b.ctx)} · 7d ${si(b.ctx7)} (≤${si(ctxTarget)})`,
      ...(b.ctx > ctxTarget ? { level: "warn" as const } : {}),
    },
    {
      label: "steps/h",
      value: `${b.stepsHour.toFixed(0)} · 7d ${b.stepsHour7.toFixed(0)}`,
    },
  ]
}
