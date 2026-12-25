/**
 * Which accounts jobs may use, and how far.
 *
 * Pure, and stricter than the balancer on purpose: the plugin serves the
 * operator and treats an unknown account as usable, the door spends what the
 * operator lent it and treats unknown as "not available".
 */
import {
  ceilingFor,
  creditHeadroom,
  hasPassedReset,
  quotaForAccount,
  type AccountQuota,
  type QuotaCache,
  type QuotaWindow,
} from "../balance/index.ts"
import { parseRatio, type ClaudeAuthConfig } from "../config.ts"

export type AccountPolicy = {
  enabled: boolean
  /** Ratio 0..1 of the 5h window at which the account stops serving jobs. */
  limit5h: number
  /** The same for the weekly window. */
  limit7d: number
  /** Whether a job may spend paid extra on this account. */
  paidExtra: boolean
  /** USD a day at list price; set whenever `paidExtra` is. */
  paidExtraDailyMaxUsd: number
}

export const DEFAULT_LIMIT = 0.85

/** A reading older than this says nothing about now. */
export const READING_MAX_AGE_S = 60 * 60

const KEYS = new Set([
  "enabled",
  "limit5h",
  "limit7d",
  "paidExtra",
  "paidExtraDailyMaxUsd",
])

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v)

/**
 * Read the `door` section. Throws on anything it does not understand: a
 * misspelt limit that was skipped would spend quota nobody meant to lend.
 */
export function parseDoorPolicy(raw: unknown): Record<string, AccountPolicy> {
  if (raw === undefined) return {}
  if (!isObject(raw)) throw new Error("door: must be an object")
  for (const k of Object.keys(raw)) {
    if (k !== "accounts" && k !== "runMinutes")
      throw new Error(`door.${k}: unknown setting`)
  }
  if (raw.accounts === undefined) return {}
  if (!isObject(raw.accounts)) {
    throw new Error("door.accounts: must be an object")
  }
  const out: Record<string, AccountPolicy> = {}
  for (const [id, v] of Object.entries(raw.accounts)) {
    const at = `door.accounts.${id}`
    if (!isObject(v)) throw new Error(`${at}: must be an object`)
    for (const k of Object.keys(v)) {
      if (!KEYS.has(k)) throw new Error(`${at}.${k}: unknown setting`)
    }
    const flag = (k: string): boolean => {
      if (v[k] === undefined) return false
      if (typeof v[k] !== "boolean") {
        throw new Error(`${at}.${k}: must be true or false`)
      }
      return v[k]
    }
    const limit = (k: string): number => {
      if (v[k] === undefined) return DEFAULT_LIMIT
      const r = parseRatio(v[k] as string | number, Number.NaN)
      if (!(r > 0 && r <= 1)) {
        throw new Error(`${at}.${k}: must be above 0% and at most 100%`)
      }
      return r
    }
    const paidExtra = flag("paidExtra")
    const max = v.paidExtraDailyMaxUsd
    if (
      max !== undefined &&
      !(typeof max === "number" && Number.isFinite(max) && max > 0)
    ) {
      throw new Error(`${at}.paidExtraDailyMaxUsd: must be an amount above 0`)
    }
    if (paidExtra && max === undefined) {
      throw new Error(
        `${at}: paidExtra is allowed without paidExtraDailyMaxUsd; set a daily maximum`,
      )
    }
    out[id] = {
      enabled: flag("enabled"),
      limit5h: limit("limit5h"),
      limit7d: limit("limit7d"),
      paidExtra,
      paidExtraDailyMaxUsd: typeof max === "number" ? max : 0,
    }
  }
  return out
}

export type Verdict =
  | { use: "free"; load: number }
  /** A window is spent and the account may pay; the ledger decides next. */
  | { use: "paid"; load: number; until?: number }
  | { use: "no"; why: "unknown" | "login" }
  /** `until` is unix seconds, absent when no reset time was read. */
  | { use: "no"; why: "limit"; until?: number }

const spent = (w: QuotaWindow, now: number): boolean =>
  w.utilization >= 1 || (w.status === "rejected" && (w.resetsAt ?? 0) > now)

/** Whether a per-model cap ("Opus 4.5") speaks about `model`. */
function capCovers(cap: string, model: string): boolean {
  const words = cap.toLowerCase().replaceAll(".", "-").split(/\s+/)
  return words.every((w) => model.toLowerCase().includes(w))
}

/** The account's reading, or undefined when it says nothing about now. */
export function currentReading(
  source: string,
  cache: QuotaCache,
  nowS: number,
  maxAgeS: number = READING_MAX_AGE_S,
): AccountQuota | undefined {
  const q = quotaForAccount(source, cache, nowS, maxAgeS)
  if (!q || q.loginExpired) return q
  if (!q.fiveHour || !q.sevenDay || hasPassedReset(q, nowS)) return undefined
  return q
}

/** May this account serve one call to `model` now? */
export function judge(
  account: { source: string; id: string },
  policy: AccountPolicy,
  cache: QuotaCache,
  cfg: Pick<ClaudeAuthConfig, "accountIds">,
  model: string,
  nowS: number,
): Verdict {
  const q = currentReading(account.source, cache, nowS)
  if (q?.loginExpired) return { use: "no", why: "login" }
  if (!q?.fiveHour || !q.sevenDay) return { use: "no", why: "unknown" }

  const limit5h = Math.min(policy.limit5h, ceilingFor(cfg, account.id, "5h"))
  const limit7d = Math.min(policy.limit7d, ceilingFor(cfg, account.id, "7d"))
  const over: Array<number | undefined> = []
  for (const [w, limit] of [
    [q.fiveHour, limit5h],
    [q.sevenDay, limit7d],
  ] as const) {
    if (w.utilization >= limit || spent(w, nowS)) over.push(w.resetsAt)
  }
  for (const l of q.limits ?? []) {
    if (l.kind !== "weekly_scoped" || !l.model) continue
    if (l.resetsAt !== undefined && l.resetsAt <= nowS) continue
    if (l.percent / 100 >= limit7d && capCovers(l.model, model)) {
      over.push(l.resetsAt)
    }
  }
  const load = Math.max(q.fiveHour.utilization, q.sevenDay.utilization)
  if (over.length === 0) return { use: "free", load }
  const known = over.filter((t): t is number => t !== undefined)
  const until =
    known.length === over.length ? { until: Math.max(...known) } : {}
  // Between the limit and the end of the window the allowance is the
  // operator's; paying starts only where there is no allowance left.
  if (
    policy.paidExtra &&
    (spent(q.fiveHour, nowS) || spent(q.sevenDay, nowS)) &&
    creditHeadroom(q.extra)
  ) {
    return { use: "paid", load, ...until }
  }
  return { use: "no", why: "limit", ...until }
}

/** How long this run of the door lasts, or undefined when it has no set end. */
export function parseRunMinutes(raw: unknown): number | undefined {
  if (!isObject(raw) || raw.runMinutes === undefined) return undefined
  const m = raw.runMinutes
  if (!(typeof m === "number" && m > 0 && m <= 1440)) {
    throw new Error("door.runMinutes: must be above 0 and at most 1440")
  }
  return m
}
