/**
 * The files behind the capacity tools, the warning and the sidebar line.
 *
 * Every OpenCode process appends to the same usage log and work log, so what
 * this reads is the whole machine, not one session. An append is a single
 * `appendFileSync` of one line, which the OS applies atomically at this size;
 * a reader drops a torn final line.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"

import { getConfig } from "../config.ts"
import { dataFile } from "../paths.ts"
import {
  accountKey,
  ceilingFor,
  liveIdToSource,
  prune,
  readQuotaCache,
  readSamples,
  readUsage,
  type UsageEvent,
} from "../balance/index.ts"
import { toReqs, type Inputs, type Req, type WorkRecord } from "./burn.ts"
import { capacity, type Capacity } from "./capacity.ts"
import { toSourceKeys, type PaceSample } from "./forecast.ts"

const DAY_MS = 86_400_000
const WORK_KEEP_MS = 90 * DAY_MS

export const workPath = () => dataFile("work.jsonl")

export function readWork(
  path: string = workPath(),
  nowMs = Date.now(),
): WorkRecord[] {
  let text: string
  try {
    text = readFileSync(path, "utf-8")
  } catch {
    return []
  }
  const out: WorkRecord[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      const w = JSON.parse(line) as WorkRecord
      if (typeof w?.session === "string" && w.at >= nowMs - WORK_KEEP_MS)
        out.push(w)
    } catch {
      continue
    }
  }
  return out
}

/** shortcut: never rotated, one small line per finished piece of work; rotate like usage.jsonl if it ever grows. */
export function appendWork(w: WorkRecord, path: string = workPath()): void {
  try {
    const dir = dirname(path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(path, `${JSON.stringify(w)}\n`, "utf-8")
  } catch {
    // Non-fatal: a lost training sample must not fail a report.
  }
}

/**
 * The forecast's samples: the compact 8-day file, or the request log when that
 * does not yet cover an hour (a fresh install). Same rule as the sidebar.
 */
export function paceSamples(
  samples: PaceSample[],
  nowMs: number,
  events: () => UsageEvent[] = () => readUsage(nowMs - 7 * DAY_MS),
): PaceSample[] {
  const spanMs =
    samples.length > 0
      ? Math.max(...samples.map((s) => s.at)) -
        Math.min(...samples.map((s) => s.at))
      : 0
  if (spanMs >= 3_600_000) return samples
  return events().flatMap((e) =>
    e.kind === "request"
      ? [
          {
            account: e.account,
            at: e.created_at,
            u5: e.utilization_5h,
            u7: e.utilization_7d,
          },
        ]
      : [],
  )
}

/** Ceilings the pool may spend, keyed by source. */
export function poolCeilings(
  sources: string[],
): Record<string, { five: number; week: number }> {
  const cfg = getConfig()
  const out: Record<string, { five: number; week: number }> = {}
  for (const source of sources) {
    const id = accountKey(source)
    out[source] = {
      five: ceilingFor(cfg, id, "5h"),
      week: ceilingFor(cfg, id, "7d"),
    }
  }
  return out
}

export function loadInputs(
  sources: string[],
  nowMs: number = Date.now(),
  toSource: (key: string) => string | undefined = liveIdToSource,
): Inputs {
  const events = readUsage(nowMs - 7 * DAY_MS)
  const compact = prune(readSamples(), nowMs).map((s) => ({
    account: s.account,
    at: s.at,
    u5: s.u5,
    u7: s.u7,
    reqs: s.reqs,
    input: s.input,
    output: s.output,
    cacheRead: s.cacheRead,
    cacheWrite: s.cacheWrite,
  }))
  return {
    nowMs,
    reqs: toSourceKeys(toReqs(events), toSource),
    pace: toSourceKeys(
      paceSamples(compact, nowMs, () => events),
      toSource,
    ),
    quota: readQuotaCache(),
    accounts: sources,
    ceilings: poolCeilings(sources),
    work: readWork(workPath(), nowMs),
  }
}

let memo: { at: number; result: { cap: Capacity; reqs: Req[] } } | undefined

/** One capacity run per `ttlMs`: it reads the logs, and the warning and sidebar both ask often. */
export function cachedCapacity(
  sources: string[],
  nowMs: number = Date.now(),
  ttlMs = 60_000,
): { cap: Capacity; reqs: Req[] } | undefined {
  if (memo && nowMs - memo.at < ttlMs) return memo.result
  try {
    const inp = loadInputs(sources, nowMs)
    const cap = capacity(inp, { confidence: getConfig().capacityConfidence })
    memo = { at: nowMs, result: { cap, reqs: inp.reqs } }
    return memo.result
  } catch {
    return undefined
  }
}

/** Test seam. */
export function resetCapacityCache(): void {
  memo = undefined
}
