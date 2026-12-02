/**
 * The burn rate in one unit: AW, an account-week, 100% of one account's weekly (7d) quota.
 *
 * Why not dollars: opencode.db misses traffic that does not pass through it, and a dollar
 * figure has no target of its own. The weekly gauge is what actually runs out, so tokens are
 * converted to the share of it they consumed. The conversion is learned live: tokens carried
 * by the telemetry buckets where an account's u7 rose, over the sum of those rises.
 *
 * Pure, like forecast.ts: the TUI reads the files and passes them in.
 */

import type { Row } from "./tokens.ts"

const HOUR = 3_600_000
/** Token weights relative to a fresh input token. */
const W = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 }
/** Blended list price per weighted token, about what 7 days of opencode.db cost/tokens gives; only the $ shown depends on it. */
export const USD_PER_WEIGHTED_TOKEN = 2.2e-6
/** A rise of u7 this large in one bucket is a window turning over or a gap, not use. */
const MAX_RISE = 0.2

export type AwSample = {
  account: string
  /** Milliseconds. */
  at: number
  u7?: number
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export type AwAccount = {
  name: string
  /** Weekly utilisation, 0..1+. */
  u7?: number
  /** Unix seconds the weekly window resets. */
  resetsAt?: number
  expired?: boolean
  inRotation: boolean
}

export type Rotation = {
  /** AW left on accounts that can serve now. */
  room: number
  /** Hours until each exhausted account's window returns, soonest first, each worth 1 AW. */
  refills: number[]
  /** Hours until a usable account's window resets, which is when its used share comes back. */
  horizon?: number
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const weigh = (s: AwSample) =>
  n(s.input) * W.input +
  n(s.output) * W.output +
  n(s.cacheRead) * W.cacheRead +
  n(s.cacheWrite) * W.cacheWrite

/** Weighted tokens per AW over the last 7 days, or undefined before any u7 has moved. */
export function calibrate(samples: readonly AwSample[], now: number) {
  const by = new Map<string, AwSample[]>()
  for (const s of samples) by.set(s.account, [...(by.get(s.account) ?? []), s])
  let tokens = 0
  let rise = 0
  for (const xs of by.values()) {
    xs.sort((a, b) => a.at - b.at)
    let prev: number | undefined
    for (const s of xs) {
      if (typeof s.u7 !== "number") continue
      const d = prev === undefined ? -1 : s.u7 - prev
      if (s.at >= now - 7 * 24 * HOUR && d >= 0 && d < MAX_RISE) {
        tokens += weigh(s)
        rise += d
      }
      prev = s.u7
    }
  }
  return rise > 0 ? tokens / rise : undefined
}

/** AW per day over the last `hours`, every account together. */
export function burnPerDay(
  samples: readonly AwSample[],
  now: number,
  hours: number,
  tokensPerAw: number,
): number {
  let t = 0
  for (const s of samples) if (s.at >= now - hours * HOUR) t += weigh(s)
  return t / tokensPerAw / (hours / 24)
}

/** A window that has already reset is empty, whatever the last reading said. */
const used = (a: AwAccount, now: number) =>
  a.resetsAt !== undefined && a.resetsAt * 1000 <= now ? 0 : a.u7

export function rotation(
  accounts: readonly AwAccount[],
  now: number,
): Rotation {
  const h = (a: AwAccount) =>
    a.resetsAt === undefined ? undefined : (a.resetsAt * 1000 - now) / HOUR
  const live = accounts.filter(
    (a) => a.inRotation && !a.expired && used(a, now) !== undefined,
  )
  const usable = live.filter((a) => used(a, now)! < 1)
  const ahead = (xs: AwAccount[]) =>
    xs
      .map(h)
      .filter((v): v is number => v !== undefined && v > 0)
      .sort((x, y) => x - y)
  return {
    room: usable.reduce((s, a) => s + (1 - used(a, now)!), 0),
    refills: ahead(live.filter((a) => used(a, now)! >= 1)),
    horizon: ahead(usable)[0],
  }
}

/** Hours until the rotation is empty at `perDay` AW/day, counting each refill when it lands. */
export function runway(r: Rotation, perDay: number): number {
  const rate = perDay / 24
  if (rate <= 0) return Infinity
  let level = r.room
  let t = 0
  for (const at of r.refills) {
    if (t + level / rate <= at) break
    level += 1 - rate * (at - t)
    t = at
  }
  return t + Math.max(0, level) / rate
}

/** AW/day that lasts to the horizon: the tightest of "supply so far / time so far" at every refill and the horizon. */
export function breakEven(r: Rotation): number | undefined {
  if (r.horizon === undefined) return undefined
  const marks = [...r.refills.filter((t) => t < r.horizon!), r.horizon]
  return Math.min(...marks.map((t, i) => (r.room + i) / (t / 24)))
}

const fix = (v: number, d = 2) => v.toFixed(d)
const hrs = (v: number) =>
  Number.isFinite(v) ? `${Math.round(v)}h` : "no burn"

export function awRows(
  samples: readonly AwSample[],
  accounts: readonly AwAccount[],
  now: number,
): { rows: Row[]; note?: string } {
  const perAw = calibrate(samples, now)
  if (perAw === undefined)
    return { rows: [{ label: "burn", value: "calibrating", level: "ok" }] }
  const [h6, h24, d7] = [6, 24, 168].map((h) =>
    burnPerDay(samples, now, h, perAw),
  )
  const rot = rotation(accounts, now)
  const rows: Row[] = [
    {
      label: "burn",
      value: `${fix(h6!)} 6h ${fix(h24!)} 24h ${fix(d7!)} 7d`,
      level: "ok",
    },
    {
      label: "room",
      value: [
        `${fix(rot.room, 1)} AW`,
        ...rot.refills.map((t) => `+1@${Math.round(t)}h`),
      ].join(" "),
      level: rot.room < 0.25 ? "critical" : rot.room < 0.75 ? "warn" : "ok",
    },
  ]
  const run = runway(rot, h24!)
  const short = rot.horizon !== undefined && run < rot.horizon
  if (rot.horizon !== undefined)
    rows.push({
      label: "runway",
      value: short
        ? `${hrs(run)} < ${hrs(rot.horizon)} (${Math.round(run - rot.horizon)}h)`
        : `${hrs(run)} >= ${hrs(rot.horizon)} horizon`,
      level: short ? "critical" : "ok",
    })
  const even = breakEven(rot)
  if (even !== undefined) {
    const cut = h24! > 0 ? Math.round((even / h24! - 1) * 100) : 0
    rows.push({
      label: "break-even",
      value: `${fix(even)} AW/d ${cut < 0 ? `(${cut}%)` : "(no cut)"}`,
      level: cut < 0 ? "warn" : "ok",
    })
  }
  const spare = accounts
    .filter(
      (a) =>
        !a.inRotation &&
        !a.expired &&
        used(a, now) !== undefined &&
        used(a, now)! < 1,
    )
    .sort((x, y) => used(x, now)! - used(y, now)!)[0]
  if (short && spare)
    rows.push({
      label: "spare",
      value: `${spare.name} ${Math.round(used(spare, now)! * 100)}% (+${fix(1 - used(spare, now)!, 1)} AW)`,
      level: "ok",
    })
  return {
    rows,
    note: `(1 AW ≈ $${((perAw * USD_PER_WEIGHTED_TOKEN) / 1000).toFixed(1)}k)`,
  }
}
