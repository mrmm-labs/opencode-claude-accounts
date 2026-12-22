/**
 * Who is draining the pool, and will it last. The attribution and pace layer
 * under the burn, capacity and work-report tools.
 *
 * forecast.ts answers "how fast does the pool drain". A dispatcher needs the
 * same model split by session, and asked "what if the load grows". This file
 * adds exactly that and nothing parallel: the utilisation-per-weight ratio is
 * forecast.ts's learner, the pool is its `poolSlots`, the run-out test is its
 * `simulate`. Pure, like forecast.ts; capacity-data.ts reads the files.
 *
 * The model, kept small enough to check by hand:
 *  - A request's utilisation is  k x f(model) x cost.  cost is the request's
 *    list price (otel.ts), which already prices Opus, Sonnet, Haiku and each
 *    cache tier apart. k is the account's learned utilisation per USD. f is a
 *    per-model correction learned from 5-minute buckets that one model
 *    dominates (>= 80% of the cost), shrunk to 1 by n/(n+8): with no evidence
 *    the price table is the answer.
 *  - Pace of the pool is Holt's damped linear smoothing of its 10-minute burn
 *    (level l, trend b; a=0.3, B=0.1, phi=0.9), read one hour ahead:
 *    l + (phi + ... + phi^6) b, never below 0. The EWMA of forecast.ts has no
 *    trend, so a ramping fleet reads low exactly when sizing matters.
 *  - Uncertainty is a moving-block bootstrap of that series: a scenario joins
 *    random overlapping 30-minute blocks until it covers the horizon and
 *    scales the pace by mean(resample) / mean(series). Blocks keep the
 *    burstiness an i.i.d. bootstrap would wash out. 200 scenarios, fixed seed:
 *    the same inputs give the same answer.
 *  - Each scenario runs forecast.ts's simulate() on the pool's slots at
 *    (our pace x factor + added load) with outside burn scaled alike. It
 *    passes if no account runs dry before the horizon.
 *  - Horizon: the latest 5h reset among usable accounts, no sooner than 30
 *    minutes and no later than 5 hours ahead.
 *  - The weekly window is simulated apart, to the weekly reset (weekly.ts),
 *    and its ratio is learned from the 8-day samples: the 7d gauge ticks 1%
 *    at a time, which the two-hour request log cannot resolve.
 */
import { costUsd } from "../otel.ts"
import {
  formatDuration,
  quotaEntry,
  type QuotaCache,
  type UsageEvent,
} from "../balance/index.ts"
import {
  burnHistory,
  forecast,
  learnRatio,
  learnSpanRatio,
  median,
  outsideBurn,
  poolSlots,
  simulate,
  type Forecast,
  type PaceSample,
  type Slot,
} from "./forecast.ts"
import {
  weekExhaust,
  weekHorizon,
  weeklyAccount,
  type WeeklyAccount,
} from "./weekly.ts"

export type Family = "haiku" | "sonnet" | "opus" | "other"
export const familyOf = (model: string): Family =>
  /opus/i.test(model)
    ? "opus"
    : /sonnet/i.test(model)
      ? "sonnet"
      : /haiku/i.test(model)
        ? "haiku"
        : "other"

/** One served request, in the account key space the forecast uses. */
export type Req = {
  at: number
  account: string
  model: string
  session?: string
  parent?: string
  agent?: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** List price, USD. */
  cost: number
  u5?: number
  u7?: number
}

/** A finished piece of work, written by the work report and read back as a training sample. */
export type WorkRecord = {
  at: number
  session: string
  model: string
  agent?: string
  complexity?: Complexity
  estIn?: number
  estOut?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  u5: number
  u7: number
  hours: number
  poolBefore?: number
  poolAfter?: number
}

export type Complexity = "trivial" | "small" | "medium" | "large"

export type Inputs = {
  nowMs: number
  reqs: Req[]
  /** The forecast's samples (long memory), same as the sidebar's. */
  pace: PaceSample[]
  quota: QuotaCache
  accounts: string[]
  ceilings?: Record<string, { five: number; week: number }>
  work: WorkRecord[]
}

const HOUR_MS = 3_600_000
const BUCKET_MS = 10 * 60_000
const SERIES_BUCKETS = 36
const PER_HOUR = HOUR_MS / BUCKET_MS
const ATTR_BUCKET_MS = 5 * 60_000
const DOMINANT = 0.8
const FACTOR_PSEUDO = 8
const SCENARIOS = 200
const BLOCK = 3
const SEED = 0x9e3779b9
const HOLT = { alpha: 0.3, beta: 0.1, phi: 0.9, ahead: 6 }
const FLAT_BELOW_PCT = 10
const MIN_HORIZON_S = 30 * 60
const MAX_HORIZON_S = 5 * 3600
/** A 7d ratio is taken over spans of at least this much gauge rise, three 1% ticks. */
const SPAN_RISE_7D = 0.03

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : 0

/** Usage-log rows as requests. Accounts are left as logged; map them with toSourceKeys. */
export function toReqs(events: UsageEvent[]): Req[] {
  const out: Req[] = []
  for (const e of events) {
    if (e.kind !== "request") continue
    const u = {
      input: num(e.input),
      output: num(e.output),
      cacheRead: num(e.cacheRead),
      cacheWrite: num(e.cacheWrite),
      cacheWrite1h: num(e.cacheWrite1h),
    }
    out.push({
      at: e.created_at,
      account: e.account,
      model: e.model,
      ...(e.session ? { session: e.session } : {}),
      ...(e.parent ? { parent: e.parent } : {}),
      ...(e.agent ? { agent: e.agent } : {}),
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite + u.cacheWrite1h,
      cost: costUsd(e.model, u) ?? costUsd("sonnet", u) ?? 0,
      ...(typeof e.utilization_5h === "number" ? { u5: e.utilization_5h } : {}),
      ...(typeof e.utilization_7d === "number" ? { u7: e.utilization_7d } : {}),
    })
  }
  return out.sort((a, b) => a.at - b.at)
}

const tokensOf = (r: Req) => r.input + r.output + r.cacheRead + r.cacheWrite

// --- session tree -----------------------------------------------------------

/** Session -> parent, from the newest row that names one. A session with none is a root. */
export function parentMap(reqs: Req[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const r of reqs) if (r.session && r.parent) m.set(r.session, r.parent)
  return m
}

export function rootOf(id: string, parents: Map<string, string>): string {
  let cur = id
  for (let i = 0; i < 10; i++) {
    const p = parents.get(cur)
    if (!p) break
    cur = p
  }
  return cur
}

/** `id` and, when asked, every session below it. */
export function treeOf(
  id: string,
  parents: Map<string, string>,
  includeSub: boolean,
): Set<string> {
  const ids = new Set([id])
  if (!includeSub) return ids
  for (const child of parents.keys()) {
    let cur: string | undefined = child
    for (let i = 0; i < 10 && cur; i++) {
      if (cur === id) {
        ids.add(child)
        break
      }
      cur = parents.get(cur)
    }
  }
  return ids
}

// --- attribution ------------------------------------------------------------

export type Attribution = {
  /** Utilisation per USD, per account; the pool median stands in for an unseen one. */
  k5: Record<string, number | undefined>
  k7: Record<string, number | undefined>
  pool5?: number
  pool7?: number
  factor: Partial<Record<Family, number>>
}

type Bucket = PaceSample & { byFamily: Partial<Record<Family, number>> }

function buckets(reqs: Req[]): Bucket[] {
  const m = new Map<string, Bucket>()
  for (const r of reqs) {
    const at = Math.floor(r.at / ATTR_BUCKET_MS) * ATTR_BUCKET_MS
    const key = `${r.account}|${at}`
    let b = m.get(key)
    if (!b) m.set(key, (b = { at, account: r.account, cost: 0, byFamily: {} }))
    if (r.u5 !== undefined) b.u5 = r.u5
    if (r.u7 !== undefined) b.u7 = r.u7
    b.cost = (b.cost ?? 0) + r.cost
    const f = familyOf(r.model)
    b.byFamily[f] = (b.byFamily[f] ?? 0) + r.cost
  }
  return [...m.values()].sort((a, b) => a.at - b.at)
}

/** USD per token, per account and pool-wide, from the requests: converts a per-token ratio to the per-USD one. */
function costPerToken(reqs: Req[]): {
  by: Map<string, number>
  pool: number
} {
  const sum = new Map<string, { cost: number; tokens: number }>()
  let cost = 0
  let tokens = 0
  for (const r of reqs) {
    const s = sum.get(r.account) ?? { cost: 0, tokens: 0 }
    s.cost += r.cost
    s.tokens += tokensOf(r)
    sum.set(r.account, s)
    cost += r.cost
    tokens += tokensOf(r)
  }
  return {
    by: new Map(
      [...sum].map(([a, s]) => [a, s.tokens > 0 ? s.cost / s.tokens : 0]),
    ),
    pool: tokens > 0 ? cost / tokens : 0,
  }
}

/**
 * `pace` is the long compact samples. The 7d ratio comes from them when they
 * resolve one (see learnSpanRatio), and from the request buckets otherwise.
 */
export function learnAttribution(
  reqs: Req[],
  pace: PaceSample[] = [],
): Attribution {
  const byAccount = new Map<string, Bucket[]>()
  for (const b of buckets(reqs)) {
    const arr = byAccount.get(b.account) ?? []
    arr.push(b)
    byAccount.set(b.account, arr)
  }
  const k5: Attribution["k5"] = {}
  const k7: Attribution["k7"] = {}
  const rel: Partial<Record<Family, number[]>> = {}
  for (const [a, rows] of byAccount) {
    k5[a] = learnRatio(rows, "u5")
    k7[a] = learnRatio(rows, "u7")
    const k = k5[a]
    if (k === undefined) continue
    let prev: number | undefined
    for (const b of rows) {
      if (b.u5 === undefined) continue
      const cost = b.cost ?? 0
      if (prev !== undefined && b.u5 > prev && cost > 0) {
        for (const [f, c] of Object.entries(b.byFamily) as [Family, number][])
          if (c / cost >= DOMINANT)
            (rel[f] ??= []).push((b.u5 - prev) / cost / k)
      }
      prev = b.u5
    }
  }
  const cpt = costPerToken(reqs)
  const longByAccount = new Map<string, PaceSample[]>()
  for (const s of pace) {
    const arr = longByAccount.get(s.account) ?? []
    arr.push(s)
    longByAccount.set(s.account, arr)
  }
  for (const [a, rows] of longByAccount) {
    const k = learnSpanRatio(
      [...rows].sort((x, y) => x.at - y.at),
      "u7",
      SPAN_RISE_7D,
    )
    const perToken = rows.every((s) => s.cost === undefined)
    const price = perToken ? cpt.by.get(a) || cpt.pool : 1
    if (k !== undefined && price > 0) k7[a] = k / price
  }
  const factor: Attribution["factor"] = {}
  for (const [f, xs] of Object.entries(rel) as [Family, number[]][]) {
    const raw = Math.min(4, Math.max(0.25, median(xs)))
    factor[f] = 1 + (raw - 1) * (xs.length / (xs.length + FACTOR_PSEUDO))
  }
  const med = (o: Record<string, number | undefined>) => {
    const xs = Object.values(o).filter((v): v is number => v !== undefined)
    return xs.length ? median(xs) : undefined
  }
  return { k5, k7, pool5: med(k5), pool7: med(k7), factor }
}

/** The utilisation, as a share of one account's window, a request is credited with. */
export function attribute(
  r: Pick<Req, "account" | "model" | "cost">,
  a: Attribution,
): { u5: number; u7: number } {
  const f = a.factor[familyOf(r.model)] ?? 1
  return {
    u5: (a.k5[r.account] ?? a.pool5 ?? 0) * f * r.cost,
    u7: (a.k7[r.account] ?? a.pool7 ?? 0) * f * r.cost,
  }
}

export type Stats = {
  requests: number
  sessions: number
  first: number
  last: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  u5: number
  u7: number
  cost: number
  /** Hours with a request, in 10-minute buckets. */
  activeH: number
  byModel: Map<string, { tokens: number; cost: number; u5: number }>
  /** Newest named agent and the model carrying most of the cost. */
  agent?: string
  model?: string
}

/** Totals over the sessions in `ids` (all of them when undefined). */
export function sessionStats(
  reqs: Req[],
  ids: Set<string> | undefined,
  att: Attribution,
  fromMs = 0,
): Stats {
  const s: Stats = {
    requests: 0,
    sessions: 0,
    first: Infinity,
    last: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    u5: 0,
    u7: 0,
    cost: 0,
    activeH: 0,
    byModel: new Map(),
  }
  const seen = new Set<string>()
  const slots = new Set<number>()
  for (const r of reqs) {
    if (r.at < fromMs) continue
    if (ids && !(r.session && ids.has(r.session))) continue
    s.requests++
    seen.add(r.session ?? "")
    s.first = Math.min(s.first, r.at)
    s.last = Math.max(s.last, r.at)
    s.input += r.input
    s.output += r.output
    s.cacheRead += r.cacheRead
    s.cacheWrite += r.cacheWrite
    s.cost += r.cost
    const at = attribute(r, att)
    s.u5 += at.u5
    s.u7 += at.u7
    slots.add(Math.floor(r.at / BUCKET_MS))
    if (r.agent) s.agent = r.agent
    const m = s.byModel.get(r.model) ?? { tokens: 0, cost: 0, u5: 0 }
    m.tokens += tokensOf(r)
    m.cost += r.cost
    m.u5 += at.u5
    s.byModel.set(r.model, m)
  }
  s.sessions = seen.size
  s.activeH = (slots.size * BUCKET_MS) / HOUR_MS
  s.model = [...s.byModel.entries()].sort(
    (a, b) => b[1].cost - a[1].cost,
  )[0]?.[0]
  return s
}

// --- series, Holt, bootstrap, trend -----------------------------------------

/** Attributed 5h utilisation per hour in 10-minute buckets over 6 h, oldest first. */
export function attributedSeries(
  reqs: Req[],
  ids: Set<string> | undefined,
  att: Attribution,
  nowMs: number,
): number[] {
  const out = Array.from({ length: SERIES_BUCKETS }, () => 0)
  const from = nowMs - SERIES_BUCKETS * BUCKET_MS
  for (const r of reqs) {
    if (r.at < from || r.at > nowMs) continue
    if (ids && !(r.session && ids.has(r.session))) continue
    const i = Math.min(
      SERIES_BUCKETS - 1,
      Math.floor((r.at - from) / BUCKET_MS),
    )
    out[i]! += attribute(r, att).u5 * PER_HOUR
  }
  return out
}

/** The pool's own gauge burn, per hour, in 10-minute buckets over 6 h. */
export function poolSeries(pace: PaceSample[], nowMs: number): number[] {
  return burnHistory(
    pace,
    nowMs,
    SERIES_BUCKETS * BUCKET_MS,
    SERIES_BUCKETS,
  ).map((x) => x * PER_HOUR)
}

export function holt(y: number[]): { level: number; trend: number } {
  if (y.length === 0) return { level: 0, trend: 0 }
  const { alpha, beta, phi } = HOLT
  let l = y[0]!
  let b = 0
  for (let t = 1; t < y.length; t++) {
    const prev = l
    l = alpha * y[t]! + (1 - alpha) * (l + phi * b)
    b = beta * (l - prev) + (1 - beta) * phi * b
  }
  return { level: l, trend: b }
}

/** Holt's damped forecast `h` steps ahead, never below zero. */
export function holtAhead(
  s: { level: number; trend: number },
  h: number = HOLT.ahead,
): number {
  let damp = 0
  for (let i = 1; i <= h; i++) damp += HOLT.phi ** i
  return Math.max(0, s.level + s.trend * damp)
}

/** mulberry32: 32 bits of state, passes the usual smoke tests, and is one line to audit. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Per-scenario multipliers on the pace: mean of a block resample over the series mean. */
export function blockFactors(
  series: number[],
  horizonBuckets: number,
  scenarios = SCENARIOS,
  seed = SEED,
): number[] {
  const n = series.length
  const mean = n ? series.reduce((a, b) => a + b, 0) / n : 0
  if (n < BLOCK || mean <= 0) return Array.from({ length: scenarios }, () => 1)
  const rand = rng(seed)
  const blocks = Math.max(1, Math.ceil(horizonBuckets / BLOCK))
  return Array.from({ length: scenarios }, () => {
    let sum = 0
    for (let i = 0; i < blocks; i++) {
      const start = Math.floor(rand() * (n - BLOCK + 1))
      for (let j = 0; j < BLOCK; j++) sum += series[start + j]!
    }
    return sum / (blocks * BLOCK) / mean
  })
}

export type Trend = { dir: "rising" | "falling" | "flat"; pct?: number }

/** The last 30 minutes against the 30 before. Within 10% either way is flat. */
export function trendOf(series: number[]): Trend {
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
  const last = sum(series.slice(-BLOCK))
  const prev = sum(series.slice(-2 * BLOCK, -BLOCK))
  if (prev <= 0) return last > 0 ? { dir: "rising" } : { dir: "flat", pct: 0 }
  const pct = ((last - prev) / prev) * 100
  return {
    dir:
      Math.abs(pct) < FLAT_BELOW_PCT ? "flat" : pct > 0 ? "rising" : "falling",
    pct,
  }
}

// --- the pool outlook -------------------------------------------------------

export type Outlook = {
  now: number
  horizon: number
  base: Forecast
  /** Holt-based "now" pace over the EWMA's, applied to ours and outside alike. */
  scale: number
  ours5: number
  ours7: number
  factors: number[]
  /** True when at least one pool account has a 7d reading. */
  weekKnown: boolean
  /** Our weekly pace over our 5h pace, from attribution; undefined when unknown. */
  weekRatio?: number
  weekSlots: Slot[]
  /** Unix seconds the weekly simulation runs to: the latest weekly reset, at most a week out. */
  weekHorizon: number
  /** The 5h window: does the pool reach `horizon` with `extra5` more pace per hour. */
  run: (extra5: number) => { pOk: number; exhaust: number[] }
  /**
   * The weekly window, to `weekHorizon`: `extra7` more weekly pace per hour
   * while the added agents run (until `horizon`), the pool's own pace after.
   */
  runWeek: (extra7: number) => { pOk: number; exhaust: number[] }
  series: number[]
}

export function buildOutlook(inp: Inputs, att: Attribution): Outlook {
  const now = Math.floor(inp.nowMs / 1000)
  const own = inp.pace.filter((s) => inp.accounts.includes(s.account))
  const ceilings = inp.ceilings ?? {}
  const ceilingOf = (a: string, w: "five" | "week") => {
    const c = ceilings[a]?.[w]
    return c === undefined ? 1 : Math.min(Math.max(c, 0), 1)
  }
  const base = forecast(inp.pace, inp.quota, inp.accounts, now, { ceilings })
  const burn = outsideBurn(own, now)
  const slotIn = {
    quota: inp.quota,
    accounts: inp.accounts,
    now,
    burn,
    ceilingOf,
  }
  const five = poolSlots(slotIn, "fiveHour", "five", 5 * 3600)
  const week = poolSlots(slotIn, "sevenDay", "week", 7 * 86400)
  const weekKnown = inp.accounts.some(
    (a) =>
      typeof (
        quotaEntry(inp.quota, a) as
          | { sevenDay?: { utilization?: unknown } }
          | undefined
      )?.sevenDay?.utilization === "number",
  )

  const series = poolSeries(own, inp.nowMs)
  const holtPace = holtAhead(holt(series))
  const scale =
    base.nowPace > 0 ? Math.min(4, Math.max(0.25, holtPace / base.nowPace)) : 1
  const ours5 = base.nowPace > 0 ? base.five.ourPace * scale : holtPace
  const ours7 = base.week.ourPace

  const resets = five.flatMap((s) =>
    s.blocked || !s.resetsAt ? [] : [s.resetsAt],
  )
  const horizon = Math.min(
    now + MAX_HORIZON_S,
    Math.max(now + MIN_HORIZON_S, resets.length ? Math.max(...resets) : 0),
  )
  const factors = blockFactors(series, Math.ceil((horizon - now) / 600))
  const wHorizon = weekHorizon(week, now)
  const weekFactors = blockFactors(series, Math.ceil((wHorizon - now) / 600))

  const w = sessionStats(inp.reqs, undefined, att, inp.nowMs - 7 * 86_400_000)
  const weekRatio = w.u5 > 0 && w.u7 > 0 ? w.u7 / w.u5 : undefined

  const run = (extra5: number) => {
    const exhaust = factors.map(
      (f) =>
        simulate(
          five.map((s) => ({
            ...s,
            outsidePerStep: (s.outsidePerStep ?? 0) * scale * f,
          })),
          ours5 * f + extra5,
          now,
          horizon,
        ) ?? Infinity,
    )
    return {
      pOk: exhaust.filter((t) => t === Infinity).length / exhaust.length,
      exhaust,
    }
  }
  const runWeek = (extra7: number) => {
    const exhaust = weekKnown
      ? weekExhaust(
          week,
          ours7,
          weekFactors,
          now,
          wHorizon,
          extra7 > 0 ? { pace: extra7, until: horizon } : undefined,
        )
      : weekFactors.map(() => Infinity)
    return {
      pOk: exhaust.filter((t) => t === Infinity).length / exhaust.length,
      exhaust,
    }
  }
  return {
    now,
    horizon,
    base,
    scale,
    ours5,
    ours7,
    factors,
    weekKnown,
    ...(weekRatio !== undefined ? { weekRatio } : {}),
    weekSlots: week,
    weekHorizon: wHorizon,
    run,
    runWeek,
    series,
  }
}

/** The p-th quantile (0..1) of unsorted values; Infinity means "never". */
export function quantile(xs: number[], p: number): number {
  if (xs.length === 0) return Infinity
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!
}

// --- the burn report --------------------------------------------------------

export type RootLine = {
  root: string
  sessions: number
  subagents: number
  requests: number
  lastAt: number
  tokensPerHour: number
  share5PerHour: number
}

export type BurnReport = {
  scope: "session" | "all"
  session?: string
  stats?: Stats
  /** Rate window in hours: the last hour, or the session's life if shorter. */
  windowH: number
  rates?: {
    share5: number
    share7: number
    byModel: { model: string; tokensPerHour: number; share5PerHour: number }[]
  }
  now5?: number
  typical5?: number
  trend?: Trend
  roots?: RootLine[]
  outside: { five?: number; week?: number }
  pool: {
    nowPace: number
    typicalPace: number
    pOk: number
    horizon: number
    p10: number
    p50: number
    p90: number
  }
  /** The weekly window, simulated to the weekly reset. */
  weekly: {
    /** At least one pool account has a 7d reading. */
    known: boolean
    now: number
    horizon: number
    pOk: number
    p10: number
    p50: number
    p90: number
    accounts: WeeklyAccount[]
  }
  untrained: boolean
  /** No 7d ratio learned: the 7d rates read 0. */
  untrained7: boolean
}

/** Attributed 7d burn per account over the last hour, share of the window per hour. */
export function accountRates7(
  reqs: Req[],
  att: Attribution,
  nowMs: number,
): Map<string, number> {
  const m = new Map<string, number>()
  for (const r of reqs)
    if (r.at >= nowMs - HOUR_MS)
      m.set(r.account, (m.get(r.account) ?? 0) + attribute(r, att).u7)
  return m
}

export function burnReport(
  inp: Inputs,
  opts: {
    session?: string
    includeSub?: boolean
    scope?: "session" | "all"
    activeMin?: number
  },
): BurnReport {
  const att = learnAttribution(inp.reqs, inp.pace)
  const o = buildOutlook(inp, att)
  const parents = parentMap(inp.reqs)
  const scope = opts.scope ?? "session"
  const q = o.run(0)
  const wq = o.runWeek(0)
  const rates7 = accountRates7(inp.reqs, att, inp.nowMs)
  const own = inp.pace.filter((s) => inp.accounts.includes(s.account))
  const ob = outsideBurn(own, o.now)
  const known = (w: "five" | "week") => {
    const ps = Object.values(ob).map((x) => x[w].pace)
    return ps.some((p) => p !== undefined)
      ? ps.reduce<number>((a, p) => a + (p ?? 0), 0)
      : undefined
  }
  const report: BurnReport = {
    scope,
    windowH: 1,
    outside: { five: known("five"), week: known("week") },
    pool: {
      nowPace: o.base.nowPace,
      typicalPace: o.base.typicalPace,
      pOk: q.pOk,
      horizon: o.horizon,
      p10: quantile(q.exhaust, 0.1),
      p50: quantile(q.exhaust, 0.5),
      p90: quantile(q.exhaust, 0.9),
    },
    weekly: {
      known: o.weekKnown,
      now: o.now,
      horizon: o.weekHorizon,
      pOk: wq.pOk,
      p10: quantile(wq.exhaust, 0.1),
      p50: quantile(wq.exhaust, 0.5),
      p90: quantile(wq.exhaust, 0.9),
      accounts: inp.accounts.flatMap((a, i) =>
        o.weekKnown && o.weekSlots[i]
          ? [
              weeklyAccount(
                o.weekSlots[i],
                a,
                rates7.get(a) ?? 0,
                ob[a]?.week.pace ?? 0,
                o.now,
              ),
            ]
          : [],
      ),
    },
    untrained: att.pool5 === undefined,
    untrained7: att.pool7 === undefined,
  }

  if (scope === "all") {
    const since = inp.nowMs - (opts.activeMin ?? 30) * 60_000
    const active = new Set<string>()
    for (const r of inp.reqs) if (r.at >= since) active.add(r.session ?? "")
    const roots = new Map<string, Set<string>>()
    for (const s of active) {
      const root = s ? rootOf(s, parents) : ""
      const set = roots.get(root) ?? new Set()
      set.add(s)
      roots.set(root, set)
    }
    report.roots = [...roots.entries()]
      .map(([root, members]) => {
        const tree = root ? treeOf(root, parents, true) : new Set([""])
        const unknownRoot = root === ""
        const st = sessionStats(
          inp.reqs.filter((r) =>
            unknownRoot ? !r.session : tree.has(r.session ?? "\0"),
          ),
          undefined,
          att,
          since,
        )
        const hrs = Math.max(1 / 6, Math.min(1, (inp.nowMs - since) / HOUR_MS))
        return {
          root: root || "(no session)",
          sessions: members.size,
          subagents: [...members].filter((m) => m && parents.has(m)).length,
          requests: st.requests,
          lastAt: st.last,
          tokensPerHour:
            (st.input + st.output + st.cacheRead + st.cacheWrite) / hrs,
          share5PerHour: st.u5 / hrs,
        }
      })
      .sort((a, b) => b.share5PerHour - a.share5PerHour)
    return report
  }

  const id = opts.session
  if (!id) return report
  const ids = treeOf(id, parents, opts.includeSub ?? true)
  const life = sessionStats(inp.reqs, ids, att)
  report.session = id
  report.stats = life
  if (life.requests === 0) return report
  const winH = Math.max(1 / 6, Math.min(1, (inp.nowMs - life.first) / HOUR_MS))
  report.windowH = winH
  const recent = sessionStats(inp.reqs, ids, att, inp.nowMs - HOUR_MS)
  const series = attributedSeries(inp.reqs, ids, att, inp.nowMs)
  report.rates = {
    share5: recent.u5 / winH,
    share7: recent.u7 / winH,
    byModel: [...recent.byModel.entries()]
      .map(([model, m]) => ({
        model,
        tokensPerHour: m.tokens / winH,
        share5PerHour: m.u5 / winH,
      }))
      .sort((a, b) => b.share5PerHour - a.share5PerHour),
  }
  report.now5 = holtAhead(holt(series))
  report.typical5 = life.activeH > 0 ? life.u5 / life.activeH : 0
  report.trend = trendOf(series)
  return report
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

function weeklyLines(
  wk: BurnReport["weekly"],
  nameOf: (account: string) => string,
  clock: (epoch: number) => string,
): string[] {
  if (!wk.known)
    return [
      "Note: weekly window not simulated (no 7d reading from any pool account).",
    ]
  const span = (t: number) => formatDuration(Math.max(0, t - wk.now))
  const when = (t: number) =>
    t === Infinity ? `>${span(wk.horizon)}` : span(t)
  const names = wk.accounts.map((a) => nameOf(a.account))
  const width = Math.max(0, ...names.map((n) => n.length))
  return [
    "",
    `weekly (7d) window, each account's share used, reset and attributed burn:`,
    ...wk.accounts.map((a, i) => {
      const state =
        a.used >= a.ceiling
          ? "at its limit"
          : a.runsOutAt !== undefined
            ? `runs out in ${span(a.runsOutAt)}`
            : "lasts to its reset"
      return `  ${names[i]!.padEnd(width)} 7d ${Math.round(a.used * 100)}%${a.resetsAt ? ` · resets ${clock(a.resetsAt)} (in ${span(a.resetsAt)})` : ""} · ${pct(a.ratePerHour)}/h attributed · ${state}`
    }),
    `weekly exhaustion: P10 ${when(wk.p10)} · P50 ${when(wk.p50)} · P90 ${when(wk.p90)}; lasts to the weekly reset ${clock(wk.horizon)} in ${Math.round(wk.pOk * 100)}% of futures`,
  ]
}
const tok = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(0)}k`
      : `${Math.round(n)}`

export function formatBurn(
  r: BurnReport,
  clock: (epoch: number) => string,
  nameOf: (account: string) => string = (a) => a,
): string {
  const now = Math.floor(Date.now() / 1000)
  const when = (t: number) =>
    t === Infinity
      ? `>${formatDuration(r.pool.horizon - now)}`
      : formatDuration(Math.max(0, t - now))
  const lines: string[] = []
  if (r.scope === "all") {
    lines.push(
      "Sessions active on this machine (share of one account's 5h window, attributed):",
    )
    for (const x of r.roots ?? [])
      lines.push(
        `  ${x.root.slice(0, 30).padEnd(30)} ${String(x.sessions).padStart(2)} session(s), ${x.subagents} subagent(s) · ${tok(x.tokensPerHour)} tok/h · ${pct(x.share5PerHour)}/h · ${x.requests} req`,
      )
    if (!r.roots?.length) lines.push("  none")
  } else if (!r.stats || r.stats.requests === 0) {
    lines.push(`No requests recorded for ${r.session ?? "this session"} yet.`)
  } else {
    const s = r.stats
    lines.push(
      `Burn: ${r.session}${s.sessions > 1 ? ` (+${s.sessions - 1} subsessions)` : ""}, ${s.requests} requests, ${tok(s.input + s.output + s.cacheRead + s.cacheWrite)} tokens in all`,
      `rate (last ${r.windowH.toFixed(1)}h): 5h ${pct(r.rates?.share5 ?? 0)}/h · 7d ${pct(r.rates?.share7 ?? 0)}/h of one account window (attributed)`,
      ...(r.rates?.byModel ?? []).map(
        (m) =>
          `  ${m.model}: ${tok(m.tokensPerHour)} tok/h · ${pct(m.share5PerHour)}/h`,
      ),
      `pace: now ${pct(r.now5 ?? 0)}/h · typical ${pct(r.typical5 ?? 0)}/h · ${r.trend?.dir ?? "flat"}${r.trend?.pct !== undefined && r.trend.dir !== "flat" ? ` ${r.trend.pct > 0 ? "+" : ""}${r.trend.pct.toFixed(0)}%` : ""} vs the previous 30 min`,
    )
  }
  const o = r.outside
  lines.push(
    "",
    `pool: ${pct(r.pool.nowPace)}/h now (typical ${pct(r.pool.typicalPace)}/h); reaches reset ${clock(r.pool.horizon)} in ${Math.round(r.pool.pOk * 100)}% of futures`,
    `5h window, time to exhaustion: P10 ${when(r.pool.p10)} · P50 ${when(r.pool.p50)} · P90 ${when(r.pool.p90)}`,
    `outside (other machines and clients on the same subscriptions): 5h ${o.five === undefined ? "unknown" : `${pct(o.five)}/h`} · 7d ${o.week === undefined ? "unknown" : `${pct(o.week)}/h`}`,
  )
  if (r.untrained)
    lines.push(
      "Note: too little data to attribute utilisation per token yet; shares read 0.",
    )
  lines.push(...weeklyLines(r.weekly, nameOf, clock))
  if (r.weekly.known && r.untrained7)
    lines.push(
      "Note: no 7d ratio learned yet; attributed 7d rates read 0 (the pool's weekly exhaustion still follows the gauge).",
    )
  return lines.join("\n")
}
