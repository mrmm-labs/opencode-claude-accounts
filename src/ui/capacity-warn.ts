/**
 * The spawn warning: a toast when a new subagent starts past the advised count.
 *
 * Thin on purpose. The decision (activeSubagents, warningText) is pure and
 * lives with the model in tui/capacity.ts; this gathers the pool and the
 * request log, once a minute at most, and never throws into a request.
 *
 * A burst of agents is invisible in the log until their first responses end,
 * so this process also remembers the starts it has seen itself.
 */
import { listAccounts } from "../credentials.ts"
import { familyOf, type Family } from "../tui/burn.ts"
import { activeSubagents, warningText } from "../tui/capacity.ts"
import { cachedCapacity } from "../tui/capacity-data.ts"
import { resetClock } from "../tui/chip.ts"

const WINDOW_MS = 5 * 60_000
const started = new Map<string, { family: Family; at: number }>()

export function spawnWarning(
  session: string,
  model: string,
  nowMs: number,
): { title: string; message: string } | undefined {
  const family = familyOf(model)
  for (const [id, s] of started)
    if (s.at < nowMs - WINDOW_MS) started.delete(id)
  started.set(session, { family, at: nowMs })
  const r = cachedCapacity(
    listAccounts().map((a) => a.source),
    nowMs,
  )
  if (!r) return undefined
  const mine = [...started]
    .filter(([, s]) => s.family === family)
    .map(([id]) => id)
  const count = activeSubagents(r.reqs, family, nowMs, session, WINDOW_MS, mine)
  return warningText(r.cap, family, count, (e) => resetClock(e))
}

/** Test seam. */
export function resetStarts(): void {
  started.clear()
}
