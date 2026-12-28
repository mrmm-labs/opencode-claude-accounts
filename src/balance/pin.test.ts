import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { beforeEach, describe, it } from "node:test"

// A running process, with its own HOME: what the switcher writes on disk has to
// change which account serves, not only what a pure function returns.
process.env.HOME = mkdtempSync(join(tmpdir(), "pin-home-"))
mkdirSync(join(process.env.HOME, ".config", "opencode"), { recursive: true })

const { candidatePaths, resetConfigCache } = await import("../config.ts")
const {
  AUTO_SOURCE,
  getActiveAccount,
  initAccounts,
  saveAccountSource,
  setActiveAccountSource,
} = await import("../credentials.ts")
const { dataFile } = await import("../paths.ts")
const { maybeRotate, selectionRecovery } = await import("./rotate.ts")
const { resetBindings, resolveSessionCredentials } =
  await import("./sessions.ts")

const account = (source: string) => ({
  source,
  label: source,
  credentials: {
    accessToken: `tok-${source}`,
    refreshToken: "ref",
    expiresAt: Date.now() + 6 * 3600_000,
  },
})
const reading = (utilization: number) => ({
  fiveHour: { utilization, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
  representative: "five_hour" as const,
  observedAt: Math.floor(Date.now() / 1000),
})
const writeQuotaCache = (cache: Record<string, unknown>) => {
  mkdirSync(dirname(dataFile("quota.json")), { recursive: true })
  writeFileSync(dataFile("quota.json"), JSON.stringify(cache))
}
const configure = (over: Record<string, unknown> = {}) => {
  writeFileSync(
    candidatePaths()[0]!,
    JSON.stringify({
      autoSwitch: true,
      bindBy: "session",
      pinBlocksRotation: true,
      preset: "team",
      presets: { team: { accounts: ["one", "two"] } },
      ...over,
    }),
  )
  resetConfigCache()
}
const active = () => getActiveAccount()?.source
const tokenFor = (session: string) =>
  resolveSessionCredentials(session)?.accessToken

beforeEach(() => {
  resetBindings()
  configure()
  initAccounts([account("one"), account("two"), account("new")])
  setActiveAccountSource("one")
  saveAccountSource(AUTO_SOURCE)
  writeQuotaCache({ one: reading(0.1), two: reading(0.1), new: reading(0.1) })
  maybeRotate("test")
})

describe("a pin in a running process", () => {
  it("serves from an account outside the default preset", () => {
    saveAccountSource("new")
    maybeRotate("test")
    assert.equal(active(), "new")
  })

  it("applies to the first request of a session already bound elsewhere", () => {
    assert.equal(tokenFor("s1"), "tok-one")
    saveAccountSource("new")
    assert.equal(tokenFor("s1"), undefined, "the active account serves")
    assert.equal(active(), "new")
  })

  it("is obeyed even when the pinned account is spent", () => {
    writeQuotaCache({ one: reading(0.1), two: reading(0.1), new: reading(1) })
    saveAccountSource("new")
    maybeRotate("test")
    assert.equal(active(), "new")
  })

  it("names the pinned account, not the preset, when it is spent", () => {
    writeQuotaCache({ one: reading(1), two: reading(1), new: reading(1) })
    saveAccountSource("new")
    assert.equal(selectionRecovery().next?.name, "new")
  })

  it("is undone when something else moved the process", () => {
    saveAccountSource("new")
    maybeRotate("test")
    setActiveAccountSource("one")
    maybeRotate("test")
    assert.equal(active(), "new")
  })

  it("falls back to the config when the pinned account is gone", () => {
    saveAccountSource("new")
    initAccounts([account("one"), account("two")])
    assert.equal(tokenFor("s1"), "tok-one")
  })
})

describe("a preset chosen in the switcher", () => {
  it("moves a session bound to an account it does not name", () => {
    configure({
      presets: {
        team: { accounts: ["one", "two"] },
        other: { accounts: ["new"] },
      },
    })
    assert.equal(tokenFor("s1"), "tok-one")
    saveAccountSource("preset:other")
    assert.equal(tokenFor("s1"), "tok-new")
  })
})

describe("an account no preset names", () => {
  const spent = { one: reading(1), two: reading(1), new: reading(0) }

  it("waits while the preset can serve", () => {
    assert.equal(tokenFor("s1"), "tok-one")
  })

  it("serves once the preset is spent", () => {
    writeQuotaCache(spent)
    assert.equal(tokenFor("s1"), "tok-new")
    assert.equal(selectionRecovery().anyUsable, true)
  })

  it("stays out when it is lent to jobs or not in the enabled list", () => {
    writeQuotaCache(spent)
    configure({ door: { accounts: { new: {} } } })
    assert.notEqual(tokenFor("s1"), "tok-new")
    configure({ accounts: ["one", "two"] })
    assert.notEqual(tokenFor("s2"), "tok-new")
  })

  it("stays out while a lent account cannot be recognised", () => {
    writeQuotaCache(spent)
    configure({ door: { accounts: { "not-seen-yet": {} } } })
    assert.notEqual(tokenFor("s1"), "tok-new")
  })
})
