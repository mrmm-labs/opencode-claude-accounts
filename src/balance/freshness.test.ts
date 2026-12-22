import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ClaudeAccount, ClaudeCredentials } from "../keychain.ts"
import {
  readQuotaCache,
  setLoginExpired,
  writeQuotaForAccount,
  type AccountQuota,
} from "./quota.ts"
import { quotaAge, recoverLogins, watchLogins } from "./freshness.ts"

const NOW = 1_800_000_000
const NOW_MS = NOW * 1000
const HOUR_MS = 3_600_000

const tmp = () => join(mkdtempSync(join(tmpdir(), "fresh-")), "q.json")
const creds = (expiresAt: number, tag: string): ClaudeCredentials => ({
  accessToken: `tok-${tag}`,
  refreshToken: `ref-${tag}`,
  expiresAt,
})
const account = (source: string, c: ClaudeCredentials): ClaudeAccount => ({
  label: source,
  source,
  credentials: c,
})

function okFetch(calls: string[]): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push(headers.authorization ?? "")
    return {
      status: 200,
      headers: new Headers(),
      json: async () => ({ five_hour: { utilization: 12, resets_at: null } }),
    } as unknown as Response
  }) as unknown as typeof fetch
}

const flagged = (p: string, source = "acct-a") => {
  writeQuotaForAccount(
    source,
    {
      fiveHour: { utilization: 1 },
      sevenDay: { utilization: 1, resetsAt: NOW + 6 * 3600 },
      observedAt: NOW - 3 * 3600,
    } as AccountQuota,
    p,
  )
  setLoginExpired(source, true, p)
}

describe("recoverLogins", () => {
  it("re-reads a flagged account's Keychain item and recovers once it holds a valid token", async () => {
    const p = tmp()
    const a = account("acct-a", creds(NOW_MS - HOUR_MS, "old"))
    flagged(p)
    let item = creds(NOW_MS - HOUR_MS, "old")
    const calls: string[] = []
    const deps = {
      accounts: () => [a],
      read: () => item,
      fetchImpl: okFetch(calls),
      path: p,
      now: () => NOW,
    }

    assert.deepEqual(await recoverLogins(deps), [])
    assert.ok(readQuotaCache(p)["acct-a"]?.loginExpired)
    assert.equal(calls.length, 0)

    item = creds(NOW_MS + 8 * HOUR_MS, "new")
    assert.deepEqual(await recoverLogins(deps), ["acct-a"])
    const e = readQuotaCache(p)["acct-a"]
    assert.equal(e?.loginExpired, undefined)
    assert.equal(a.credentials.accessToken, "tok-new")
    assert.deepEqual(calls, ["Bearer tok-new"])
    assert.equal(e?.fiveHour?.utilization, 0.12)
    assert.equal(e?.observedAt, NOW)
  })

  it("does not touch the Keychain for an account that is not flagged", async () => {
    const p = tmp()
    const a = account("acct-a", creds(NOW_MS + HOUR_MS, "ok"))
    writeQuotaForAccount(
      "acct-a",
      { fiveHour: { utilization: 0.2 }, observedAt: NOW } as AccountQuota,
      p,
    )
    const r = await recoverLogins({
      accounts: () => [a],
      read: () => {
        throw new Error("must not read")
      },
      path: p,
      now: () => NOW,
    })
    assert.deepEqual(r, [])
  })

  it("keeps the flag when the Keychain read fails", async () => {
    const p = tmp()
    flagged(p)
    const r = await recoverLogins({
      accounts: () => [account("acct-a", creds(NOW_MS - HOUR_MS, "old"))],
      read: () => {
        throw new Error("keychain locked")
      },
      path: p,
      now: () => NOW,
    })
    assert.deepEqual(r, [])
    assert.ok(readQuotaCache(p)["acct-a"]?.loginExpired)
  })

  it("clears the flag even when the quota fetch fails: the login is proven by the Keychain", async () => {
    const p = tmp()
    flagged(p)
    const r = await recoverLogins({
      accounts: () => [account("acct-a", creds(NOW_MS - HOUR_MS, "old"))],
      read: () => creds(NOW_MS + 8 * HOUR_MS, "new"),
      fetchImpl: (async () => {
        throw new Error("offline")
      }) as unknown as typeof fetch,
      path: p,
      now: () => NOW,
    })
    assert.deepEqual(r, ["acct-a"])
    assert.equal(readQuotaCache(p)["acct-a"]?.loginExpired, undefined)
  })
})

describe("watchLogins", () => {
  it("recovers a flagged account on its timer", async () => {
    const p = tmp()
    flagged(p)
    const stop = watchLogins(
      {
        accounts: () => [account("acct-a", creds(NOW_MS - HOUR_MS, "old"))],
        read: () => creds(NOW_MS + 8 * HOUR_MS, "new"),
        fetchImpl: okFetch([]),
        path: p,
        now: () => NOW,
      },
      5,
    )
    try {
      for (let i = 0; i < 100; i++) {
        if (!readQuotaCache(p)["acct-a"]?.loginExpired) break
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(readQuotaCache(p)["acct-a"]?.loginExpired, undefined)
    } finally {
      stop()
    }
  })
})

describe("quotaAge", () => {
  const live = { utilization: 0.4, resetsAt: NOW + 3600 }
  it("says how old a live reading is", () => {
    assert.equal(
      quotaAge({ fiveHour: live, observedAt: NOW - 180 }, NOW),
      "quota 3m old",
    )
    assert.equal(
      quotaAge({ fiveHour: live, observedAt: NOW - 45 }, NOW),
      "quota 45s old",
    )
  })
  it("calls a reading stale once a window has reset, or the login is gone, or it is too old", () => {
    const past = { utilization: 1, resetsAt: NOW - 60 }
    assert.equal(
      quotaAge({ fiveHour: past, observedAt: NOW - 180 }, NOW),
      "stale",
    )
    assert.equal(
      quotaAge(
        { fiveHour: live, observedAt: NOW - 60, loginExpired: NOW },
        NOW,
      ),
      "stale",
    )
    assert.equal(
      quotaAge({ fiveHour: live, observedAt: NOW - 13 * 3600 }, NOW),
      "stale",
    )
  })
  it("says nothing when there is no reading", () => {
    assert.equal(quotaAge(undefined, NOW), "")
  })
})
