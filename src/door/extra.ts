/**
 * What jobs spent on paid extra, per account and UTC day.
 *
 * On disk, so a restart does not hand out the daily maximum again. A call books
 * its worst case before it goes out and settles to its real cost only when that
 * is known, so a crash or an aborted stream leaves the higher number.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import { withFileLock } from "../balance/file-lock.ts"
import { dataFile } from "../paths.ts"
import { priceOf } from "../prices.ts"

type Ledger = Record<string, Record<string, number>>

export type Booking = { day: string; account: string; usd: number }

export const utcDay = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 10)

/** Unix seconds at which the next UTC day starts. */
export const nextDayS = (ms: number): number =>
  (Math.floor(ms / 86_400_000) + 1) * 86_400

/** Throws on a damaged file: an unreadable ledger must not read as "0 spent". */
function read(path: string): Ledger {
  if (!existsSync(path)) return {}
  const v: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (!v || typeof v !== "object") throw new Error("door ledger is damaged")
  return v as Ledger
}

function change(path: string, fn: (l: Ledger) => boolean): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return withFileLock(
    path,
    () => {
      const ledger = read(path)
      if (!fn(ledger)) return false
      for (const day of Object.keys(ledger).sort().slice(0, -7)) {
        delete ledger[day]
      }
      const tmp = `${path}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(ledger), { mode: 0o600 })
      renameSync(tmp, path)
      return true
    },
    5000,
  )
}

/** Book `usd`, or undefined when the day's maximum or the ledger forbids it. */
export function bookExtra(
  account: string,
  usd: number,
  maxUsd: number,
  nowMs: number,
  path: string = dataFile("door-extra.json"),
): Booking | undefined {
  const day = utcDay(nowMs)
  try {
    const ok = change(path, (l) => {
      const spent = l[day]?.[account] ?? 0
      if (!(spent + usd <= maxUsd)) return false
      l[day] = { ...l[day], [account]: spent + usd }
      return true
    })
    return ok ? { day, account, usd } : undefined
  } catch {
    // No booking, no paid call.
    return undefined
  }
}

/** Replace a booking with what the call really cost. */
export function settleExtra(
  b: Booking,
  usd: number,
  path: string = dataFile("door-extra.json"),
): void {
  try {
    change(path, (l) => {
      const spent = l[b.day]?.[b.account]
      if (spent === undefined) return false
      l[b.day] = { ...l[b.day], [b.account]: Math.max(0, spent - b.usd + usd) }
      return true
    })
  } catch {
    // The worst case stays booked.
  }
}

const MAX_CONTEXT = 1_000_000

/**
 * The most a call can cost at list price, or undefined when that is not known.
 * A token is at least one byte of text; media and server tools are not bounded
 * by the body's size.
 */
export function worstUsd(
  body: Record<string, unknown>,
  bytes: number,
): number | undefined {
  if (typeof body.model !== "string") return undefined
  if (typeof body.max_tokens !== "number" || !(body.max_tokens > 0)) {
    return undefined
  }
  for (const k of ["mcp_servers", "service_tier", "speed", "container"]) {
    if (body[k] !== undefined) return undefined
  }
  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.some((t) => t?.type !== undefined && t.type !== "custom")) {
    return undefined
  }
  const input = hasMedia([body.messages, body.system])
    ? Math.max(bytes, MAX_CONTEXT)
    : bytes
  const p = priceOf(body.model, input)
  if (!p) return undefined
  return (
    (input * Math.max(p.input, p.write5m, p.write1h) +
      body.max_tokens * p.output) /
    1e6
  )
}

export function hasMedia(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasMedia)
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  if (o.type === "image" || o.type === "document") return true
  return Object.values(o).some(hasMedia)
}

/** Media whose bytes are in the request itself, so that it cannot change. */
const INLINE = new Set(["base64", "text", "content"])

/** Whether Claude would fetch some media from elsewhere, or may do so. */
export function hasLinkedMedia(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasLinkedMedia)
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  if ((o.type === "image" || o.type === "document") && o.source) {
    const { type } = o.source as { type?: unknown }
    if (!INLINE.has(type as string)) return true
  }
  return Object.values(o).some(hasLinkedMedia)
}
