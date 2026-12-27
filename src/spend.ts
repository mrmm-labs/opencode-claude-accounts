/**
 * One line per model request with its tokens and list-price cost.
 *
 * The metrics are built from the same numbers, so this is what a dashboard is
 * checked against. It is apart from `usage.jsonl` because that file is read
 * whole by the interface and keeps only some hours. One file per day, because
 * several processes write at once and a rename by size can lose a generation.
 */
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs"
import { join } from "node:path"
import { dataFile } from "./paths.ts"
import { PRICES_VERSION } from "./prices.ts"

const KEEP_DAYS = 7
const MAX_DAY_BYTES = 32 * 1024 * 1024
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/

export type Spend = {
  session?: string
  model: string
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cacheWrite1h: number
  }
  /** Undefined for a model with no list price. */
  cost: number | undefined
}

const dayFile = (at: number) =>
  `${new Date(at).toISOString().slice(0, 10)}.jsonl`

/** Never throws: a failed write must not become a failed request. */
export function recordSpend(
  s: Spend,
  at: number = Date.now(),
  dir: string = dataFile("spend"),
): void {
  try {
    const path = join(dir, dayFile(at))
    const size = statSync(path, { throwIfNoEntry: false })?.size
    if (size === undefined) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      prune(dir, at)
    } else if (size > MAX_DAY_BYTES) return
    const row = {
      time: new Date(at).toISOString(),
      session: s.session,
      model: s.model,
      input: s.usage.input,
      output: s.usage.output,
      cache_read: s.usage.cacheRead,
      cache_write_5m: s.usage.cacheWrite,
      cache_write_1h: s.usage.cacheWrite1h,
      cost_usd: s.cost ?? null,
      prices: PRICES_VERSION,
    }
    appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 })
  } catch {
    // Non-fatal by design.
  }
}

function prune(dir: string, at: number): void {
  const oldest = dayFile(at - (KEEP_DAYS - 1) * 86_400_000)
  for (const name of readdirSync(dir)) {
    if (!DAY_FILE.test(name) || name >= oldest) continue
    try {
      unlinkSync(join(dir, name))
    } catch {
      // Another process removed it first.
    }
  }
}
