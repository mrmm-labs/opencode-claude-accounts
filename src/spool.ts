/**
 * A bounded on-disk queue for spans the collector did not take: one OTLP body per line,
 * oldest dropped first when the file would pass its cap. The exporter replays it in order
 * once the collector answers. Synchronous because it only runs on a failed post or a replay.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import { dataFile } from "./paths.ts"

export const SPOOL_CAP_BYTES = 64 * 1024 * 1024

export class Spool {
  /** Lines dropped since this process started because the file was full. */
  dropped = 0

  readonly path: string
  readonly cap: number

  constructor(path: string, cap = SPOOL_CAP_BYTES) {
    this.path = path
    this.cap = cap
  }

  size(): number {
    try {
      return statSync(this.path).size
    } catch {
      return 0
    }
  }

  read(): string[] {
    try {
      return readFileSync(this.path, "utf8").split("\n").filter(Boolean)
    } catch {
      return []
    }
  }

  append(line: string): void {
    const add = Buffer.byteLength(line) + 1
    if (add > this.cap) {
      this.dropped++
      return
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      if (this.size() + add > this.cap) {
        const keep = this.read()
        let total = add
        let from = keep.length
        while (
          from > 0 &&
          total + Buffer.byteLength(keep[from - 1]!) + 1 <= this.cap
        )
          total += Buffer.byteLength(keep[--from]!) + 1
        this.dropped += from
        writeFileSync(
          this.path,
          keep
            .slice(from)
            .map((l) => l + "\n")
            .join(""),
        )
      }
      appendFileSync(this.path, line + "\n")
    } catch {
      this.dropped++
    }
  }

  /** Removes the first n lines, the ones a replay has delivered. */
  consume(n: number): void {
    const rest = this.read().slice(n)
    try {
      writeFileSync(this.path, rest.map((l) => l + "\n").join(""))
    } catch {
      // An unwritable spool is as good as a full one: the lines stay and replay again.
    }
  }

  clear(): void {
    this.consume(Infinity)
  }
}

/** Default daily growth that marks a collector as down for long enough to matter. */
export const SPOOL_GROWTH_BUDGET_BYTES = 16 * 1024 * 1024

let shared: Spool | undefined
/** The process's spool for the OTLP exporter, shared so the status tool sees its drop count. */
export function otelSpool(): Spool {
  return (shared ??= new Spool(dataFile("otel-spool.jsonl")))
}

export interface SpoolHealth {
  size: number
  cap: number
  dropped: number
  /** Bytes grown since the baseline sample; negative after a replay. */
  growth: number
  sinceMs: number
  nearCap: boolean
  fastGrowth: boolean
}

const DAY = 24 * 60 * 60_000

/**
 * Size, drops and growth against a baseline kept in `samplePath`. The baseline is
 * taken on the first call and replaced once it is a day old, so growth covers up to a day.
 */
export function spoolHealth(
  spool: Spool,
  samplePath: string,
  now = Date.now(),
  budget = SPOOL_GROWTH_BUDGET_BYTES,
): SpoolHealth {
  const size = spool.size()
  let base: { at: number; size: number } | undefined
  try {
    const b = JSON.parse(readFileSync(samplePath, "utf8"))
    if (Number.isFinite(b?.at) && Number.isFinite(b?.size)) base = b
  } catch {}
  const sinceMs = base ? now - base.at : 0
  const growth = base ? size - base.size : 0
  if (!base || sinceMs >= DAY) {
    try {
      mkdirSync(dirname(samplePath), { recursive: true })
      writeFileSync(samplePath, JSON.stringify({ at: now, size }))
    } catch {}
  }
  return {
    size,
    cap: spool.cap,
    dropped: spool.dropped,
    growth,
    sinceMs,
    nearCap: size > 0.8 * spool.cap,
    fastGrowth: (growth * DAY) / Math.max(sinceMs, DAY) > budget,
  }
}
