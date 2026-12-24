/**
 * How many more subagents can the pool carry until it resets?
 *
 * The question a dispatcher asks before it fans out. burn.ts supplies the pool
 * (Holt pace, block-bootstrap scenarios, forecast.ts's simulator); this file
 * adds the one new unknown, the pace of an agent that does not exist yet, and
 * searches for the largest fleet that survives.
 *
 * The model, kept small enough to check by hand:
 *  - An agent's pace is learned from finished subagent sessions (and from work
 *    reports) as utilisation per hour, grouped by (model, agent, complexity).
 *  - Few samples are shrunk toward the next level up, empirical-Bayes style:
 *    mean = (n x + m p) / (n + m), m = 3 pseudo-samples, p the parent's mean.
 *    The chain is (model, agent, complexity) -> (model, agent) -> model -> a
 *    price-scaled default. 0 samples: the prior stands. Many: the data does.
 *  - The spread is mean / sqrt(n + m): a coefficient of variation of 1 with no
 *    data, falling with evidence. At confidence q the pace used is
 *    mean x (1 + z_q / sqrt(n + m)); z_q is the normal quantile (0.84 for P80,
 *    1.28 for P90).
 *  - An explicit work estimate is priced like any request (k x f x cost, with no
 *    cache, so on the high side) and is the work's total. It is blended with the
 *    learned class total, weight n / (n + m) on the learned side: the estimate
 *    leads at first, the data takes over. An agent's pace over the horizon is
 *    min(pace, total / horizon hours): one piece of work cannot burn more than
 *    its total.
 *  - A fleet of n passes in a scenario if the pool, carrying its own load plus
 *    n agents, reaches the horizon (burn.ts). Pass rates fall as n grows, so
 *    the safe n at confidence q is the largest one whose pass rate is >= q.
 *  - Model choice is not made here. This reports budget per model; the
 *    dispatcher, or the model-advisor plugin's rules, choose.
 */
import { costUsd } from "../otel.ts"
import { priceOf } from "../prices.ts"
import { formatDuration } from "../balance/index.ts"
import { recentRate } from "./forecast.ts"
import {
  buildOutlook,
  familyOf,
  learnAttribution,
  parentMap,
  quantile,
  sessionStats,
  treeOf,
  type Attribution,
  type Complexity,
  type Family,
  type Inputs,
  type Outlook,
  type Req,
  type WorkRecord,
} from "./burn.ts"
import type { Row } from "./tokens.ts"

export const CAPACITY_MAX = 12
/** Pseudo-samples the prior is worth. */
export const PRIOR_WEIGHT = 3
/** Share of one account's 5h window an agent burns per hour while it runs, on Sonnet, before any data. */
export const DEFAULT_PACE = 0.1
const toSonnet = (family: Family) =>
  priceOf(family)!.input / priceOf("sonnet")!.input
const PRICE_RATIO: Record<Family, number> = {
  haiku: toSonnet("haiku"),
  sonnet: 1,
  opus: toSonnet("opus"),
  other: 1,
}
const DEFAULT_TOTAL: Record<Complexity, number> = {
  trivial: 0.005,
  small: 0.02,
  medium: 0.06,
  large: 0.15,
}
const MIN_HOURS = 2 / 60
const QUIET_MS = 10 * 60_000
const FAMILIES: Family[] = ["haiku", "sonnet", "opus"]

/** Normal quantile, Abramowitz and Stegun 26.2.23 (error under 5e-4); 0 at or below the median. */
export function zOf(p: number): number {
  if (p <= 0.5) return 0
  const t = Math.sqrt(-2 * Math.log(1 - Math.min(p, 0.999)))
  return (
    t -
    (2.515517 + 0.802853 * t + 0.010328 * t * t) /
      (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t)
  )
}

export type AgentSample = {
  family: Family
  agent?: string
  complexity?: Complexity
  /** Utilisation per hour while it ran. */
  pace: number
  /** Utilisation it used in all. */
  total: number
}

/** The newest report per session wins, so a session reported twice counts once. */
export function dedupeWork(rows: WorkRecord[]): WorkRecord[] {
  const m = new Map<string, WorkRecord>()
  for (const r of [...rows].sort((a, b) => a.at - b.at)) m.set(r.session, r)
  return [...m.values()]
}

/** Finished subagent sessions from the log, plus every work report. */
export function agentSamples(inp: Inputs, att: Attribution): AgentSample[] {
  const parents = parentMap(inp.reqs)
  const work = dedupeWork(inp.work)
  const reported = new Set(work.map((w) => w.session))
  const bySession = new Map<string, Req[]>()
  for (const r of inp.reqs)
    if (r.session && parents.has(r.session) && !reported.has(r.session))
      bySession.set(r.session, [...(bySession.get(r.session) ?? []), r])
  const out: AgentSample[] = []
  for (const rows of bySession.values()) {
    const st = sessionStats(rows, undefined, att)
    if (st.last > inp.nowMs - QUIET_MS || !st.model || st.u5 <= 0) continue
    const hours = Math.max(MIN_HOURS, (st.last - st.first) / 3_600_000)
    out.push({
      family: familyOf(st.model),
      ...(st.agent ? { agent: st.agent } : {}),
      pace: st.u5 / hours,
      total: st.u5,
    })
  }
  for (const w of work)
    out.push({
      family: familyOf(w.model),
      ...(w.agent ? { agent: w.agent } : {}),
      ...(w.complexity ? { complexity: w.complexity } : {}),
      pace: w.u5 / Math.max(MIN_HOURS, w.hours),
      total: w.u5,
    })
  return out
}

export type Posterior = { pace: number; total?: number; n: number }

const shrink = (xs: AgentSample[], prior: Posterior): Posterior => {
  const n = xs.length
  const sum = (f: (x: AgentSample) => number) =>
    xs.reduce((a, x) => a + f(x), 0)
  return {
    pace: (sum((x) => x.pace) + PRIOR_WEIGHT * prior.pace) / (n + PRIOR_WEIGHT),
    total:
      prior.total === undefined
        ? n > 0
          ? sum((x) => x.total) / n
          : undefined
        : (sum((x) => x.total) + PRIOR_WEIGHT * prior.total) /
          (n + PRIOR_WEIGHT),
    n,
  }
}

/** Shrinkage down the chain model -> (model, agent) -> (model, agent, complexity). */
export function posterior(
  samples: AgentSample[],
  family: Family,
  agent?: string,
  complexity?: Complexity,
): Posterior {
  const r = PRICE_RATIO[family]
  let p: Posterior = {
    pace: DEFAULT_PACE * r,
    ...(complexity ? { total: DEFAULT_TOTAL[complexity] * r } : {}),
    n: 0,
  }
  let xs = samples.filter((s) => s.family === family)
  p = shrink(xs, p)
  if (agent) {
    xs = xs.filter((s) => s.agent === agent)
    p = shrink(xs, p)
  }
  if (complexity) {
    xs = xs.filter((s) => s.complexity === complexity)
    p = shrink(xs, p)
  }
  return p
}

export type WorkSpec = {
  complexity?: Complexity
  estIn?: number
  estOut?: number
  agent?: string
}

export type AgentDemand = {
  /** Mean pace after shrinkage, utilisation per hour. */
  pace: number
  total?: number
  /** Samples at the most specific level asked for. */
  n: number
  /** Pace at the confidence asked, capped by the work's total over the horizon. */
  effective: number
  estimateIgnored?: boolean
}

export function agentDemand(
  samples: AgentSample[],
  att: Attribution,
  family: Family,
  work: WorkSpec | undefined,
  z: number,
  horizonH: number,
): AgentDemand {
  const post = posterior(samples, family, work?.agent, work?.complexity)
  let total = post.total
  let estimateIgnored = false
  if (work?.estIn !== undefined || work?.estOut !== undefined) {
    const k = att.pool5
    if (k === undefined) estimateIgnored = true
    else {
      const cost =
        costUsd(family === "other" ? "sonnet" : family, {
          input: work.estIn ?? 0,
          output: work.estOut ?? 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
        }) ?? 0
      const est = k * (att.factor[family] ?? 1) * cost
      const w = post.n / (post.n + PRIOR_WEIGHT)
      total = total === undefined ? est : w * total + (1 - w) * est
    }
  }
  const infl = 1 + z / Math.sqrt(post.n + PRIOR_WEIGHT)
  const pace = post.pace * infl
  const effective =
    total === undefined
      ? pace
      : Math.min(pace, (total * infl) / Math.max(horizonH, MIN_HOURS))
  return {
    pace: post.pace,
    ...(total !== undefined ? { total } : {}),
    n: post.n,
    effective,
    ...(estimateIgnored ? { estimateIgnored } : {}),
  }
}

/** The window that limits a fleet; "none" when both allow the largest fleet searched. */
export type Binding = "5h" | "7d" | "both" | "none"

export function bindingOf(five: number, week: number): Binding {
  if (five === week) return five >= CAPACITY_MAX ? "none" : "both"
  return five < week ? "5h" : "7d"
}

/**
 * The largest fleet each window carries in at least a share q of scenarios, and
 * the smaller of the two. An agent's weekly burn is its 5h burn times the
 * learned weekly ratio, for as long as the 5h horizon.
 */
export function safeCount(
  o: Outlook,
  perAgent: number,
  q: number,
): { n: number; five: number; week: number } {
  const largest = (pOk: (k: number) => number) => {
    let n = 0
    for (let k = 1; k <= CAPACITY_MAX; k++) {
      if (pOk(k) < q) break
      n = k
    }
    return n
  }
  const ratio = o.weekRatio ?? 0
  const five = o.run(0).pOk >= q ? largest((k) => o.run(k * perAgent).pOk) : 0
  const week =
    o.runWeek(0).pOk >= q
      ? largest((k) => o.runWeek(k * perAgent * ratio).pOk)
      : 0
  return { n: Math.min(five, week), five, week }
}

export type ModelCapacity = {
  family: Family
  samples: number
  pace: number
  total?: number
  safe: { p50: number; p80: number; p90: number; at: number }
  /** The window that sets `safe.at`, and what each window alone would carry. */
  binds: Binding
  by: { five: number; week: number }
  /** With a work spec: the budget holds at least one such agent at the confidence. */
  fits?: boolean
}

export type Capacity = {
  now: number
  horizon: number
  confidence: number
  /** Share of futures where the pool lasts with no new agent, in the tighter window. */
  baseOk: number
  baseOk5: number
  baseOk7: number
  /** Unix seconds of the next weekly reset the 7d simulation runs to. */
  weekHorizon: number
  /** Time to exhaustion with no new agent: the earlier of the two windows, per quantile. */
  p10: number
  p50: number
  p90: number
  models: ModelCapacity[]
  /** At least one pool account has a 7d reading. */
  weekKnown: boolean
  /** A 7d ratio was learned, so agents' weekly burn is counted. */
  weekRatioKnown: boolean
  untrained: boolean
  estimateIgnored: boolean
}

export function capacity(
  inp: Inputs,
  opts: { confidence?: number; model?: string; work?: WorkSpec } = {},
): Capacity {
  const conf = opts.confidence ?? 0.9
  const att = learnAttribution(inp.reqs, inp.pace)
  const o = buildOutlook(inp, att)
  const samples = agentSamples(inp, att)
  const horizonH = (o.horizon - o.now) / 3600
  const want = opts.model ? familyOf(opts.model) : undefined
  const base = o.run(0)
  const baseWeek = o.runWeek(0)
  let ignored = false
  const models = FAMILIES.filter(
    (f) => !want || want === "other" || f === want,
  ).map((family): ModelCapacity => {
    const at = (q: number) => {
      const d = agentDemand(samples, att, family, opts.work, zOf(q), horizonH)
      if (d.estimateIgnored) ignored = true
      return safeCount(o, d.effective, q)
    }
    const d = agentDemand(samples, att, family, opts.work, zOf(conf), horizonH)
    const atConf = at(conf)
    const safe = {
      p50: at(0.5).n,
      p80: at(0.8).n,
      p90: at(0.9).n,
      at: atConf.n,
    }
    return {
      family,
      samples: d.n,
      pace: d.pace,
      ...(d.total !== undefined ? { total: d.total } : {}),
      safe,
      binds: bindingOf(atConf.five, atConf.week),
      by: { five: atConf.five, week: atConf.week },
      ...(opts.work ? { fits: safe.at >= 1 } : {}),
    }
  })
  return {
    now: o.now,
    horizon: o.horizon,
    confidence: conf,
    baseOk: Math.min(base.pOk, baseWeek.pOk),
    baseOk5: base.pOk,
    baseOk7: baseWeek.pOk,
    weekHorizon: o.weekHorizon,
    p10: Math.min(quantile(base.exhaust, 0.1), quantile(baseWeek.exhaust, 0.1)),
    p50: Math.min(quantile(base.exhaust, 0.5), quantile(baseWeek.exhaust, 0.5)),
    p90: Math.min(quantile(base.exhaust, 0.9), quantile(baseWeek.exhaust, 0.9)),
    models,
    weekKnown: o.weekKnown,
    weekRatioKnown: o.weekRatio !== undefined,
    untrained: att.pool5 === undefined,
    estimateIgnored: ignored,
  }
}

const label = (q: number) => `P${Math.round(q * 100)}`

/** The one-line advice. */
export function adviceLine(
  c: Capacity,
  clock: (epoch: number) => string,
): string {
  const reset = clock(c.horizon)
  if (c.baseOk < c.confidence) {
    const week = c.baseOk7 <= c.baseOk5
    const wnd = week ? "7d window" : "5h window"
    return `no headroom: the ${wnd} runs dry before its reset ${clock(week ? c.weekHorizon : c.horizon)} in ${Math.round((1 - c.baseOk) * 100)}% of futures with no new agent (earliest ${label(0.1)} ${c.p10 === Infinity ? "never" : `in ${formatDuration(c.p10 - c.now)}`})${bindsText(c.models)}`
  }
  const alts = c.models.map((m) => `+${m.safe.at} ${m.family}`).join(" | ")
  return `safe (${label(c.confidence)}, each model alone): ${alts} more; pace holds until reset ${reset}${bindsText(c.models)}`
}

/** "; 7d binds for sonnet, opus" for the models a window limits, or nothing. */
function bindsText(models: ModelCapacity[]): string {
  const parts = (["7d", "5h", "both"] as const).flatMap((w) => {
    const names = models.filter((m) => m.binds === w).map((m) => m.family)
    return names.length
      ? [
          `${w === "both" ? "5h and 7d bind" : `${w} binds`} for ${names.join(", ")}`,
        ]
      : []
  })
  return parts.length ? `; ${parts.join("; ")}` : ""
}

export function formatCapacity(
  c: Capacity,
  clock: (epoch: number) => string,
): string {
  const lines = [
    `Pool until reset ${clock(c.horizon)} (${formatDuration(c.horizon - c.now)}); 5h window lasts with no new agent in ${Math.round(c.baseOk5 * 100)}% of futures.`,
    ...(c.weekKnown
      ? [
          `7d window until its reset ${clock(c.weekHorizon)} (${formatDuration(c.weekHorizon - c.now)}); lasts with no new agent in ${Math.round(c.baseOk7 * 100)}% of futures.`,
        ]
      : []),
    "",
    "model   P50  P80  P90  binds  agent pace (5h share/h)  samples",
    ...c.models.map(
      (m) =>
        `${m.family.padEnd(7)} ${String(m.safe.p50).padStart(3)}  ${String(m.safe.p80).padStart(3)}  ${String(m.safe.p90).padStart(3)}  ${m.binds.padEnd(5)}  ${`${(m.pace * 100).toFixed(1)}%`.padStart(22)}  ${m.samples}${m.samples === 0 ? " (prior)" : ""}${m.fits === undefined ? "" : m.fits ? "  fits" : "  does not fit"}`,
    ),
    "",
    adviceLine(c, clock),
    "Model choice is the dispatcher's (or the model-advisor rules'): this is budget only.",
  ]
  if (c.untrained)
    lines.push(
      "Note: too little data to attribute utilisation per token yet; paces are priors.",
    )
  if (!c.weekKnown)
    lines.push(
      "Note: weekly window not simulated (no 7d reading from any pool account).",
    )
  else if (!c.weekRatioKnown)
    lines.push(
      "Note: no 7d ratio learned yet; agents' own weekly burn counts as 0 (the pool's weekly pace still counts).",
    )
  if (c.estimateIgnored)
    lines.push(
      "Note: work estimate ignored (no utilisation-per-token ratio learned yet).",
    )
  return lines.join("\n")
}

/** The sidebar line, or undefined when there is nothing to say. */
export function capacityRow(c: Capacity): Row | undefined {
  const m = c.models.filter((x) => x.family !== "haiku")
  if (m.length === 0) return undefined
  const safe = m.map((x) => `+${x.safe.at} ${x.family}`).join(" · ")
  const week = m.some((x) => x.binds === "7d" || x.binds === "both")
  return {
    label: "agents",
    value: `safe ${safe} (${label(c.confidence)})${week ? " · 7d binds" : ""}`,
    level: m.every((x) => x.safe.at === 0) ? "warn" : "ok",
  }
}

// --- work report ------------------------------------------------------------

export type WorkReport = {
  /** Sessions the report covers: the root and its subsessions. */
  sessions: number
  record: WorkRecord
  /** Pool pace (utilisation per hour) when the work started and now. */
  poolBefore: number
  poolAfter: number
}

export function workReport(
  inp: Inputs,
  session: string,
  includeSub: boolean,
  declared: WorkSpec = {},
): WorkReport | undefined {
  const att = learnAttribution(inp.reqs, inp.pace)
  const ids = treeOf(session, parentMap(inp.reqs), includeSub)
  const st = sessionStats(inp.reqs, ids, att)
  if (st.requests === 0 || !st.model) return undefined
  const own = inp.pace.filter((s) => inp.accounts.includes(s.account))
  const half = 20 * 60
  const poolBefore = recentRate(own, "u5", st.first, half).rate
  const poolAfter = recentRate(own, "u5", inp.nowMs, half).rate
  return {
    sessions: st.sessions,
    poolBefore,
    poolAfter,
    record: {
      at: inp.nowMs,
      session,
      model: st.model,
      ...(st.agent || declared.agent
        ? { agent: declared.agent ?? st.agent }
        : {}),
      ...(declared.complexity ? { complexity: declared.complexity } : {}),
      ...(declared.estIn !== undefined ? { estIn: declared.estIn } : {}),
      ...(declared.estOut !== undefined ? { estOut: declared.estOut } : {}),
      input: st.input,
      output: st.output,
      cacheRead: st.cacheRead,
      cacheWrite: st.cacheWrite,
      u5: st.u5,
      u7: st.u7,
      hours: Math.max(MIN_HOURS, (st.last - st.first) / 3_600_000),
      poolBefore,
      poolAfter,
    },
  }
}

export function formatWorkReport(r: WorkReport, sessions: number): string {
  const w = r.record
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`
  const dir =
    r.poolBefore <= 0
      ? "n/a"
      : (() => {
          const d = ((r.poolAfter - r.poolBefore) / r.poolBefore) * 100
          return Math.abs(d) < 10
            ? "flat"
            : d > 0
              ? `up ${d.toFixed(0)}%`
              : `down ${(-d).toFixed(0)}%`
        })()
  return [
    `Work report: ${w.session}${sessions > 1 ? ` (+${sessions - 1} subsessions)` : ""}, ${w.model}${w.agent ? ` / ${w.agent}` : ""}`,
    `tokens: in ${w.input} · out ${w.output} · cache read ${w.cacheRead} · cache write ${w.cacheWrite}`,
    `utilisation used (attributed, share of one account window): 5h ${pct(w.u5)} · 7d ${pct(w.u7)}`,
    `burn rate over ${w.hours.toFixed(2)}h of work: ${pct(w.u5 / w.hours)}/h of 5h`,
    `pool pace: ${pct(r.poolBefore)}/h at start -> ${pct(r.poolAfter)}/h now (${dir})`,
    w.complexity || w.estIn !== undefined || w.estOut !== undefined
      ? `recorded as a training sample${w.complexity ? ` (${w.complexity})` : ""}${w.estIn !== undefined || w.estOut !== undefined ? `, estimated in ${w.estIn ?? "?"} / out ${w.estOut ?? "?"}` : ""}`
      : "recorded as a training sample",
  ].join("\n")
}

// --- spawn warning ----------------------------------------------------------

/**
 * Subagent sessions on this model family that STARTED in the last `windowMs`,
 * the new one included. Older ones are already in the pool's pace, which is
 * what the advice is measured against; counting them again would warn twice
 * for the same load.
 */
export function activeSubagents(
  reqs: Req[],
  family: Family,
  nowMs: number,
  newSession: string,
  windowMs = 5 * 60_000,
  /** Sessions this process saw start, which the log does not show until their first response ends. */
  seen: Iterable<string> = [],
): number {
  const parents = parentMap(reqs)
  const first = new Map<string, number>()
  for (const r of reqs)
    if (r.session && parents.has(r.session) && familyOf(r.model) === family)
      if (!first.has(r.session)) first.set(r.session, r.at)
  const ids = new Set([newSession, ...seen])
  for (const [s, at] of first) if (at >= nowMs - windowMs) ids.add(s)
  return ids.size
}

/** A warning when `count` is past the advice for the family, or undefined. */
export function warningText(
  c: Capacity,
  family: Family,
  count: number,
  clock: (epoch: number) => string,
): { title: string; message: string } | undefined {
  const m = c.models.find((x) => x.family === family)
  if (!m || count <= m.safe.at) return undefined
  return {
    title: "Subagent fleet past the advised size",
    message: `${count} active ${family} subagents; advised safe is ${m.safe.at} (${label(c.confidence)}). ${adviceLine(c, clock)}`,
  }
}
