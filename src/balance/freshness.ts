/**
 * Keeps the quota cache honest after a re-login, and says how old each reading is.
 *
 * An account flagged "login expired" was only ever cleared by a refresh of its own
 * token or by a fresh reading, and neither happens to an account nobody routes to:
 * its probe was skipped, and its in-memory token was never re-read. So a user who
 * ran `claude /login` kept seeing the old flag and a weeks-old figure. The fix is to
 * look at the Keychain again for flagged accounts only: that costs one read per
 * flagged account, and nothing for a healthy pool.
 */

import type { ClaudeAccount, ClaudeCredentials } from "../keychain.ts"
import {
  formatDuration,
  hasPassedReset,
  quotaEntry,
  readQuotaCache,
  refreshQuotas,
  setLoginExpired,
  type AccountQuota,
} from "./quota.ts"

/** Same horizon quotaForAccount uses to drop a reading. */
const MAX_AGE_S = 12 * 3600

/** Timer period while any account is flagged. */
export const LOGIN_WATCH_MS = 60_000

export type RecoverDeps = {
  accounts: () => ClaudeAccount[]
  /** Fresh read of the account's Keychain item; may throw. */
  read: (account: ClaudeAccount) => ClaudeCredentials | null
  fetchImpl?: typeof fetch
  path?: string
  now?: () => number
}

/**
 * Re-read every flagged account's Keychain item. A token that is valid again
 * clears the flag, replaces the in-memory credentials and refetches the quota.
 * Returns the sources recovered. Never throws.
 */
export async function recoverLogins(deps: RecoverDeps): Promise<string[]> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  const recovered: string[] = []
  for (const account of deps.accounts()) {
    try {
      const cache = deps.path ? readQuotaCache(deps.path) : readQuotaCache()
      if (!quotaEntry(cache, account.source)?.loginExpired) continue
      const creds = deps.read(account)
      if (!creds?.accessToken || creds.expiresAt <= now() * 1000 + 60_000)
        continue
      account.credentials = creds
      // Fetch while still flagged, so the probe cannot skip an account that
      // already holds credit data. A fresh write clears the flag itself.
      await refreshQuotas(
        [{ source: account.source, accessToken: creds.accessToken }],
        {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.path ? { path: deps.path } : {}),
          now,
        },
      ).catch(() => {})
      // The Keychain already proved the login; a failed fetch only leaves the
      // reading old, which quotaAge says.
      setLoginExpired(account.source, false, deps.path, now())
      recovered.push(account.source)
    } catch {
      continue
    }
  }
  return recovered
}

/** Run `recoverLogins` on a timer; returns the stop function. */
export function watchLogins(
  deps: RecoverDeps,
  everyMs: number = LOGIN_WATCH_MS,
): () => void {
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void recoverLogins(deps).finally(() => {
      running = false
    })
  }, everyMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * How old a reading is, for a display that must not lie silently: "quota 3m old",
 * or "stale" when it cannot be trusted (login flagged, a window already reset,
 * or older than the horizon readers drop it at). "" when there is no reading.
 */
export function quotaAge(
  q: AccountQuota | undefined,
  now: number = Math.floor(Date.now() / 1000),
): string {
  if (!q || typeof q.observedAt !== "number" || q.observedAt <= 0) return ""
  const age = Math.max(0, now - q.observedAt)
  if (q.loginExpired || hasPassedReset(q, now) || age > MAX_AGE_S)
    return "stale"
  return age < 1 ? "quota just now" : `quota ${formatDuration(age)} old`
}
