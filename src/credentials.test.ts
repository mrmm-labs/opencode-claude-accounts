import { afterEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  parseOAuthResponse,
  refreshViaOAuth,
  resolvePostTransports,
} from "./credentials.ts"
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Copy every non-test module next to this file into `tempDir`.
 *
 * These tests import a rewritten copy of credentials.ts from a temp directory,
 * so everything it can reach must exist there too. Naming the modules by hand
 * has broken four times now, each time surfacing only as ERR_MODULE_NOT_FOUND
 * against a temp path. Callers write their stubs after this runs, so a stub
 * still overrides the real module.
 */
async function copySiblingModules(tempDir: string): Promise<void> {
  const here = new URL(".", import.meta.url)
  for (const name of readdirSync(here, { recursive: true }) as string[]) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
    if (name === "credentials.ts") continue // the caller writes a rewritten copy
    const src = await readFile(new URL(name, here), "utf8")
    await mkdir(join(tempDir, dirname(name)), { recursive: true })
    await writeFile(join(tempDir, name), src, "utf8")
  }
}

type Creds = {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

async function loadCredentialsWithCountingKeychain(
  initialExpiresAt: number,
): Promise<{
  credentialsModule: {
    getCachedCredentials: (view: object) => Creds | null
    reloadCredentialsFromSource: () => Creds | null
    getCredentialsForSync: () => Creds | null
    refreshIfNeeded: (
      account:
        | { label: string; source: string; credentials: Creds }
        | undefined,
      thresholdMs: number,
      view: object | null,
    ) => Creds | null
    initAccounts: (accounts: unknown[]) => void
    invalidateCredentialCache: () => void
    refreshAccountsList: (force?: boolean) => unknown[]
    reloadActiveAccount: () => void
    forceRefreshActiveAccount: (
      refresh?: (refreshToken: string) => Creds | null,
    ) => Creds | null
  }
  keychainModule: {
    __getReadCount: () => number
    __getWriteCount: () => number
    __setCredentials: (c: Creds | null) => void
    __setAccounts: (list: unknown[]) => void
    __setReadError: (enabled: boolean) => void
    __setReadHook: (hook: (() => void) | null) => void
  }
}> {
  // Each load is a fresh plugin copy; the Keychain scan cache is process-wide.
  delete (globalThis as Record<string, unknown>).__claudeAccountsKeychainScan
  const tempDir = await mkdtemp(join(tmpdir(), "opencode-claude-auth-creds-"))
  process.env.HOME = tempDir
  await copySiblingModules(tempDir)
  const tempKeychain = join(tempDir, "keychain.ts")
  const tempBetas = join(tempDir, "betas.ts")
  const tempChildProcess = join(tempDir, "child-process.ts")
  const tempCredentials = join(tempDir, "credentials.ts")
  const sourceCredentials = await readFile(
    new URL("./credentials.ts", import.meta.url),
    "utf8",
  )
  const rewritten = sourceCredentials
    .replace(/from\s+["']\.\/(\w+)\.js["']/g, 'from "./1.ts"')
    .replace(
      'import { execFileSync, execSync } from "node:child_process"',
      'import { execFileSync, execSync } from "./child-process.ts"',
    )

  await writeFile(
    tempChildProcess,
    `export function execFileSync() {
  throw new Error("oauth disabled in test harness")
}

export function execSync(_command, options) {
  globalThis.__cliDirs?.push(options.env.CLAUDE_CONFIG_DIR ?? "unset")
  return ""
}
`,
    "utf8",
  )

  await writeFile(
    tempKeychain,
    `let readCount = 0
let writeCount = 0
let accounts = null // null = derive a single account from the credentials var
let readError = false
let readHook = null
let credentials = {
  accessToken: "token",
  refreshToken: "refresh",
  expiresAt: ${initialExpiresAt}
}

export const PRIMARY_SERVICE = "Claude Code-credentials"

export function readAllClaudeAccounts() {
  readCount += 1
  if (accounts !== null) return accounts
  return [{ label: "Account 1", source: "keychain", credentials }]
}

export function refreshAccount(source) {
  readCount += 1
  if (readError) throw new Error("Keychain read denied")
  if (readHook) readHook()
  return credentials
}

export function __setReadError(enabled) {
  readError = enabled
}

export function __setReadHook(hook) {
  readHook = hook
}

export function writeBackCredentials() {
  writeCount += 1
  return true
}

export function __getReadCount() {
  return readCount
}

export function __getWriteCount() {
  return writeCount
}

export function __setCredentials(c) {
  credentials = c
}

export function __setAccounts(list) {
  accounts = list
}
`,
    "utf8",
  )

  await writeFile(
    tempBetas,
    `export function resetExcludedBetas() {}\n`,
    "utf8",
  )
  await writeFile(tempCredentials, rewritten, "utf8")

  const [credentialsModule, keychainModule] = await Promise.all([
    import(pathToFileURL(tempCredentials).href),
    import(pathToFileURL(tempKeychain).href),
  ])

  return {
    credentialsModule: credentialsModule as {
      getCachedCredentials: () => Creds | null
      reloadCredentialsFromSource: () => Creds | null
      getCredentialsForSync: () => Creds | null
      refreshIfNeeded: (account?: {
        label: string
        source: string
        credentials: Creds
      }) => Creds | null
      initAccounts: (accounts: unknown[]) => void
      invalidateCredentialCache: () => void
      refreshAccountsList: (force?: boolean) => unknown[]
      reloadActiveAccount: () => void
      forceRefreshActiveAccount: (
        refresh?: (refreshToken: string) => Creds | null,
      ) => Creds | null
    },
    keychainModule: keychainModule as {
      __getReadCount: () => number
      __getWriteCount: () => number
      __setCredentials: (c: Creds | null) => void
      __setAccounts: (list: unknown[]) => void
      __setReadError: (enabled: boolean) => void
      __setReadHook: (hook: (() => void) | null) => void
    },
  }
}

describe("credential caching", () => {
  const home = process.env.HOME
  afterEach(() => {
    process.env.HOME = home
  })

  it("reloadCredentialsFromSource bypasses cache and stores rotated Keychain credentials", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "old-token",
            refreshToken: "old-refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])

      assert.equal(
        credentialsModule.getCachedCredentials({})?.accessToken,
        "old-token",
      )

      keychainModule.__setCredentials({
        accessToken: "new-token",
        refreshToken: "new-refresh",
        expiresAt: now + 8 * 60 * 60_000,
      })

      const reloaded = credentialsModule.reloadCredentialsFromSource()
      const readCountAfterReload = keychainModule.__getReadCount()

      assert.equal(reloaded?.accessToken, "new-token")
      assert.equal(readCountAfterReload, 1)
      assert.equal(
        credentialsModule.getCachedCredentials({})?.accessToken,
        "new-token",
      )
      assert.equal(keychainModule.__getReadCount(), readCountAfterReload)
    } finally {
      Date.now = originalNow
    }
  })

  it("reloadCredentialsFromSource returns null when the source read throws", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "old-token",
            refreshToken: "old-refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])
      credentialsModule.getCachedCredentials({})
      keychainModule.__setReadError(true)

      assert.equal(credentialsModule.reloadCredentialsFromSource(), null)
      assert.equal(keychainModule.__getReadCount(), 1)
    } finally {
      Date.now = originalNow
    }
  })

  it("reloadCredentialsFromSource rejects credentials that enter the expiry buffer during source read", async () => {
    const originalNow = Date.now
    let now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 61_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "old-token",
            refreshToken: "old-refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])
      keychainModule.__setReadHook(() => {
        now += 2_000
      })

      assert.equal(credentialsModule.reloadCredentialsFromSource(), null)
    } finally {
      Date.now = originalNow
    }
  })

  it("reloadCredentialsFromSource returns null when the source is unavailable", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "old-token",
            refreshToken: "old-refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])
      keychainModule.__setCredentials(null)

      assert.equal(credentialsModule.reloadCredentialsFromSource(), null)
    } finally {
      Date.now = originalNow
    }
  })

  it("reloadCredentialsFromSource rejects a blank access token", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "old-token",
            refreshToken: "old-refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])
      keychainModule.__setCredentials({
        accessToken: "   ",
        refreshToken: "new-refresh",
        expiresAt: now + 8 * 60 * 60_000,
      })

      assert.equal(credentialsModule.reloadCredentialsFromSource(), null)
    } finally {
      Date.now = originalNow
    }
  })

  it("getCachedCredentials reuses cached credentials within 30 second TTL", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "token",
            refreshToken: "refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])

      const first = credentialsModule.getCachedCredentials({})
      const second = credentialsModule.getCachedCredentials({})

      assert.ok(first)
      assert.ok(second)
      assert.equal(keychainModule.__getReadCount(), 0)
    } finally {
      Date.now = originalNow
    }
  })

  it("getCachedCredentials refreshes from source after TTL expires", async () => {
    const originalNow = Date.now
    let now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule } = await loadCredentialsWithCountingKeychain(
        now + 10 * 60_000,
      )

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "token",
            refreshToken: "refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])

      const first = credentialsModule.getCachedCredentials({})
      assert.ok(first)

      now += 31_000

      const second = credentialsModule.getCachedCredentials({})
      assert.ok(second)
      assert.equal(second.accessToken, "token")
    } finally {
      Date.now = originalNow
    }
  })

  it("refreshIfNeeded updates account credentials in-place after refresh", async () => {
    const originalNow = Date.now
    let now = 1_700_000_000_000
    Date.now = () => now

    try {
      // Keychain returns fresh creds with 10min expiry
      const { credentialsModule } = await loadCredentialsWithCountingKeychain(
        now + 10 * 60_000,
      )

      const account = {
        label: "Account 1",
        source: "keychain",
        credentials: {
          accessToken: "old-token",
          refreshToken: "old-refresh",
          expiresAt: now + 30_000, // expires in 30s, below 60s threshold
        },
      }

      credentialsModule.initAccounts([account])

      // First call should trigger refresh (token expiring within 60s)
      const result = credentialsModule.getCachedCredentials({})
      assert.ok(result)

      // The account object's credentials should now be updated in-place
      assert.ok(
        account.credentials.expiresAt > now + 60_000,
        "account.credentials.expiresAt should be updated after refresh",
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("getCachedCredentials returns null when no accounts are initialised", async () => {
    const { credentialsModule } = await loadCredentialsWithCountingKeychain(
      Date.now() + 10 * 60_000,
    )
    assert.equal(credentialsModule.getCachedCredentials({}), null)
  })

  it("getCredentialsForSync returns cached credentials without triggering refresh", async () => {
    const originalNow = Date.now
    let now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "keychain",
          credentials: {
            accessToken: "token",
            refreshToken: "refresh",
            expiresAt: now + 10 * 60_000,
          },
        },
      ])

      // Prime the cache
      credentialsModule.getCachedCredentials({})

      // Advance time past cache TTL
      now += 31_000

      // getCredentialsForSync should return the account's current credentials
      // without triggering a keychain read (refresh)
      const readCountBefore = keychainModule.__getReadCount()
      const syncCreds = credentialsModule.getCredentialsForSync()
      const readCountAfter = keychainModule.__getReadCount()

      assert.ok(syncCreds)
      assert.equal(syncCreds.accessToken, "token")
      assert.equal(
        readCountAfter,
        readCountBefore,
        "should not trigger keychain read",
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("refreshIfNeeded reloads file-source credentials from disk on every call", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      const account = {
        label: "Account 1",
        source: "file",
        credentials: {
          accessToken: "old-token",
          refreshToken: "old-refresh",
          expiresAt: now + 10 * 60_000,
        },
      }

      // External writer (e.g. switch_claude_account) replaces .credentials.json
      keychainModule.__setCredentials({
        accessToken: "new-token",
        refreshToken: "new-refresh",
        expiresAt: now + 10 * 60_000,
      })

      const result = credentialsModule.refreshIfNeeded(account, 60_000, {})

      assert.ok(result)
      assert.equal(
        result.accessToken,
        "new-token",
        "should return on-disk creds, not the stale in-memory copy",
      )
      assert.equal(
        account.credentials.accessToken,
        "new-token",
        "account.credentials should be updated in place so future calls see the new tokens",
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("refreshAccountsList rescans the Keychain at most every 5 min unless forced", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)
    const originalNow = Date.now
    try {
      credentialsModule.refreshAccountsList()
      const reads = keychainModule.__getReadCount()
      credentialsModule.refreshAccountsList()
      assert.equal(
        keychainModule.__getReadCount(),
        reads,
        "cached within 5 min",
      )
      credentialsModule.refreshAccountsList(true)
      assert.equal(keychainModule.__getReadCount(), reads + 1, "force rescans")
      Date.now = () => originalNow() + 5 * 60_000 + 1_000
      credentialsModule.refreshAccountsList()
      assert.equal(
        keychainModule.__getReadCount(),
        reads + 2,
        "rescans after 5 min",
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("plugin copies in one process share the Keychain scan", async () => {
    const now = Date.now()
    const first = await loadCredentialsWithCountingKeychain(now + 10 * 60_000)
    first.credentialsModule.refreshAccountsList()
    const reads = first.keychainModule.__getReadCount()
    // A second copy loads with its own module state, as one per project does on the server.
    const shared = (globalThis as Record<string, unknown>)
      .__claudeAccountsKeychainScan
    const second = await loadCredentialsWithCountingKeychain(now + 10 * 60_000)
    ;(globalThis as Record<string, unknown>).__claudeAccountsKeychainScan =
      shared
    const list = second.credentialsModule.refreshAccountsList()
    assert.equal(list.length, 1)
    assert.equal(
      second.keychainModule.__getReadCount(),
      0,
      "second copy reuses the scan",
    )
    assert.equal(first.keychainModule.__getReadCount(), reads)
  })

  it("refreshAccountsList keeps existing accounts when the source reads empty", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

    credentialsModule.initAccounts([
      {
        label: "Account 1",
        source: "keychain",
        credentials: {
          accessToken: "token",
          refreshToken: "refresh",
          expiresAt: now + 10 * 60_000,
        },
      },
    ])

    // Transient empty read (e.g. keychain race while the claude CLI
    // rewrites credentials) must not clobber a working session.
    keychainModule.__setAccounts([])
    const result = credentialsModule.refreshAccountsList()

    assert.equal(
      result.length,
      1,
      "must not clobber a healthy session with an empty account list",
    )
    assert.ok(
      credentialsModule.getCachedCredentials({}),
      "credentials must remain available after the empty read",
    )
  })

  it("refreshIfNeeded borrows a fallback account whose keychain entry was refreshed externally", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now - 1_000)

      // Active account: suffixed keychain entry with an unknown configDir,
      // so the CLI refresh is skipped (requireConfigDir) and OAuth is
      // disabled by the harness. Fallback account: its in-memory expiry is
      // stale too, but the live keychain read returns credentials that were
      // refreshed externally (e.g. by the Claude CLI in another terminal).
      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "Claude Code-credentials-aabbccdd",
          credentials: {
            accessToken: "stale-suffixed",
            refreshToken: "rt-suffixed",
            expiresAt: now - 1_000,
          },
        },
        {
          label: "Account 2",
          source: "Claude Code-credentials",
          credentials: {
            accessToken: "stale-primary",
            refreshToken: "rt-primary",
            expiresAt: now - 1_000,
          },
        },
      ])

      keychainModule.__setCredentials({
        accessToken: "externally-refreshed",
        refreshToken: "rt-new",
        expiresAt: now + 8 * 60 * 60_000,
      })

      const result = credentialsModule.refreshIfNeeded(undefined, 60_000, {})

      assert.equal(
        result?.accessToken,
        "externally-refreshed",
        "stale in-memory expiry must not prevent a live fallback keychain read",
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("fallback uses a valid in-memory account without a keychain read", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now - 1_000)

      credentialsModule.initAccounts([
        {
          label: "Account 1",
          source: "Claude Code-credentials-aabbccdd",
          credentials: {
            accessToken: "stale-suffixed",
            refreshToken: "rt-suffixed",
            expiresAt: now - 1_000,
          },
        },
        {
          label: "Account 2",
          source: "Claude Code-credentials",
          credentials: {
            accessToken: "fresh-in-memory",
            refreshToken: "rt-primary",
            expiresAt: now + 8 * 60 * 60_000,
          },
        },
      ])

      const readsBefore = keychainModule.__getReadCount()
      const result = credentialsModule.refreshIfNeeded(undefined, 60_000, {})

      assert.equal(result?.accessToken, "fresh-in-memory")
      // The refresh path now re-reads the source once before spending a
      // refresh, because refreshing rotates the token and revokes access tokens
      // held by other processes. One keychain read is far cheaper than that, so
      // the budget is "at most one", not "none" -- what still matters is that
      // borrowing an in-memory account does not walk the keychain per account.
      assert.ok(
        keychainModule.__getReadCount() <= readsBefore + 1,
        `in-memory fallback must not walk the keychain: ${readsBefore} -> ${keychainModule.__getReadCount()}`,
      )
    } finally {
      Date.now = originalNow
    }
  })

  it("borrowed credentials carry their owner and leave the failed account untouched", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule } = await loadCredentialsWithCountingKeychain(
        now - 1_000,
      )
      const owner = (
        credentialsModule as unknown as {
          credentialOwner: (c: Creds, requested: string | null) => string | null
        }
      ).credentialOwner
      const failed = {
        label: "Account 1",
        source: "Claude Code-credentials-aabbccdd",
        credentials: {
          accessToken: "stale-suffixed",
          refreshToken: "rt-suffixed",
          expiresAt: now - 1_000,
        },
      }
      const lender = {
        label: "Account 2",
        source: "Claude Code-credentials",
        credentials: {
          accessToken: "fresh-primary",
          refreshToken: "rt-primary",
          expiresAt: now + 8 * 60 * 60_000,
        },
      }
      credentialsModule.initAccounts([failed, lender])

      const borrowed = credentialsModule.refreshIfNeeded(undefined, 60_000, {})
      assert.equal(borrowed?.accessToken, "fresh-primary")
      assert.equal(owner(borrowed!, failed.source), lender.source)
      assert.equal(failed.credentials.accessToken, "stale-suffixed")
      assert.equal(lender.credentials.accessToken, "fresh-primary")
      assert.equal(owner(lender.credentials, lender.source), lender.source)

      const again = credentialsModule.refreshIfNeeded(undefined, 60_000, {})
      assert.deepEqual(again, borrowed, "the same account stands in again")
    } finally {
      Date.now = originalNow
    }
  })

  it("reloadActiveAccount picks up rotated keychain credentials in place", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

    // Keychain source: refreshIfNeeded never re-reads these while the local
    // copy looks valid, so a 401 needs an explicit source reload.
    const account = {
      label: "Account 1",
      source: "keychain",
      credentials: {
        accessToken: "token",
        refreshToken: "refresh",
        expiresAt: now + 10 * 60_000,
      },
    }
    credentialsModule.initAccounts([account])

    keychainModule.__setCredentials({
      accessToken: "rotated",
      refreshToken: "rotated-refresh",
      expiresAt: now + 10 * 60_000,
    })

    credentialsModule.reloadActiveAccount()

    assert.equal(account.credentials.accessToken, "rotated")
  })

  it("forceRefreshActiveAccount swaps in OAuth-refreshed credentials and writes back", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

    const account = {
      label: "Account 1",
      source: "keychain",
      credentials: {
        accessToken: "rejected-token",
        refreshToken: "refresh-token",
        expiresAt: now + 10 * 60_000,
      },
    }
    keychainModule.__setCredentials({ ...account.credentials })
    credentialsModule.initAccounts([account])

    const newCreds = {
      accessToken: "oauth-refreshed",
      refreshToken: "new-refresh",
      expiresAt: now + 10 * 60_000,
    }
    const seenRefreshTokens: string[] = []
    const writesBefore = keychainModule.__getWriteCount()

    const result = credentialsModule.forceRefreshActiveAccount((token) => {
      seenRefreshTokens.push(token)
      return newCreds
    })

    assert.ok(result)
    assert.equal(result.accessToken, "oauth-refreshed")
    assert.deepEqual(seenRefreshTokens, ["refresh-token"])
    assert.equal(account.credentials.accessToken, "oauth-refreshed")
    assert.equal(
      keychainModule.__getWriteCount(),
      writesBefore + 1,
      "refreshed credentials must be written back to the source",
    )
    const cached = credentialsModule.getCachedCredentials({})
    assert.equal(
      cached?.accessToken,
      "oauth-refreshed",
      "cache must serve the refreshed token immediately",
    )
  })

  it("forceRefreshActiveAccount returns null and leaves the account untouched on failure", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

    const account = {
      label: "Account 1",
      source: "keychain",
      credentials: {
        accessToken: "rejected-token",
        refreshToken: "refresh-token",
        expiresAt: now + 10 * 60_000,
      },
    }
    keychainModule.__setCredentials({ ...account.credentials })
    credentialsModule.initAccounts([account])

    const result = credentialsModule.forceRefreshActiveAccount(() => null)

    assert.equal(result, null)
    assert.equal(account.credentials.accessToken, "rejected-token")
  })

  it("forceRefreshActiveAccount does not retry right after a refusal", async () => {
    const now = Date.now()
    const { credentialsModule, keychainModule } =
      await loadCredentialsWithCountingKeychain(now + 10 * 60_000)
    const account = {
      label: "Account 1",
      source: "keychain",
      credentials: {
        accessToken: "rejected-token",
        refreshToken: "refresh-token",
        expiresAt: now + 10 * 60_000,
      },
    }
    keychainModule.__setCredentials({ ...account.credentials })
    credentialsModule.initAccounts([account])
    let calls = 0
    const refuse = () => {
      calls++
      return null
    }

    credentialsModule.forceRefreshActiveAccount(refuse)
    credentialsModule.forceRefreshActiveAccount(refuse)

    assert.equal(calls, 1)
  })

  it("forceRefreshActiveAccount takes the login another process already renewed", async () => {
    const now = Date.now()
    const { credentialsModule } = await loadCredentialsWithCountingKeychain(
      now + 10 * 60_000,
    )
    const account = {
      label: "Account 1",
      source: "keychain",
      credentials: {
        accessToken: "rejected-token",
        refreshToken: "refresh-token",
        expiresAt: now + 10 * 60_000,
      },
    }
    credentialsModule.initAccounts([account])

    const result = credentialsModule.forceRefreshActiveAccount(() => {
      throw new Error("the stored login must not be renewed again")
    })

    assert.equal(result?.accessToken, "token")
    assert.equal(account.credentials.accessToken, "token")
  })

  it("invalidateCredentialCache forces the next read to bypass the 30s TTL", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      const account = {
        label: "Account 1",
        source: "file",
        credentials: {
          accessToken: "token",
          refreshToken: "refresh",
          expiresAt: now + 10 * 60_000,
        },
      }
      credentialsModule.initAccounts([account])

      // Prime the cache
      const first = credentialsModule.getCachedCredentials({})
      assert.ok(first)

      // Server-side rotation: on-disk credentials change, but the local
      // copy still looks valid so the cache would serve it for 30s.
      keychainModule.__setCredentials({
        accessToken: "rotated-token",
        refreshToken: "rotated-refresh",
        expiresAt: now + 10 * 60_000,
      })

      const cached = credentialsModule.getCachedCredentials({})
      assert.ok(cached)
      assert.equal(
        cached.accessToken,
        "token",
        "within TTL the stale token is served from cache",
      )

      // After invalidation (e.g. a 401 from the API), the next read must
      // go back to the source instead of serving the rejected token.
      credentialsModule.invalidateCredentialCache()
      const fresh = credentialsModule.getCachedCredentials({})
      assert.ok(fresh)
      assert.equal(fresh.accessToken, "rotated-token")
    } finally {
      Date.now = originalNow
    }
  })

  it("refreshIfNeeded skips OAuth refresh writeback when on-disk file source is fresh", async () => {
    const originalNow = Date.now
    const now = 1_700_000_000_000
    Date.now = () => now

    try {
      const { credentialsModule, keychainModule } =
        await loadCredentialsWithCountingKeychain(now + 10 * 60_000)

      // In-memory copy is expiring within the 60s threshold (would normally
      // trigger the OAuth-refresh + writeBackCredentials path).
      const account = {
        label: "Account 1",
        source: "file",
        credentials: {
          accessToken: "stale-token",
          refreshToken: "stale-refresh",
          expiresAt: now + 30_000,
        },
      }

      // External writer already replaced the file with fresh creds.
      keychainModule.__setCredentials({
        accessToken: "fresh-token",
        refreshToken: "fresh-refresh",
        expiresAt: now + 10 * 60_000,
      })

      const writeCountBefore = keychainModule.__getWriteCount()
      const result = credentialsModule.refreshIfNeeded(account, 60_000, {})
      const writeCountAfter = keychainModule.__getWriteCount()

      assert.ok(result)
      assert.equal(result.accessToken, "fresh-token")
      assert.equal(
        writeCountAfter,
        writeCountBefore,
        "writeBackCredentials must not run when on-disk creds are already fresh; otherwise the stale in-memory refreshToken would be spliced into the new account's JSON blob",
      )
    } finally {
      Date.now = originalNow
    }
  })
})

describe("syncAuthJson file permissions", () => {
  it("writes auth.json with mode 0o600", async () => {
    if (process.platform === "win32") return // Windows doesn't support Unix permissions

    const originalHome = process.env.HOME
    const tempHome = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-perms-"),
    )
    process.env.HOME = tempHome

    try {
      const tempDir = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-sync-"),
      )
      await copySiblingModules(tempDir)
      const tempCredentials = join(tempDir, "credentials.ts")
      const tempKeychain = join(tempDir, "keychain.ts")
      const tempBetas = join(tempDir, "betas.ts")
      const sourceCredentials = await readFile(
        new URL("./credentials.ts", import.meta.url),
        "utf8",
      )
      const rewritten = sourceCredentials.replace(
        /from\s+["']\.\/(\w+)\.js["']/g,
        'from "./1.ts"',
      )

      await writeFile(
        tempKeychain,
        `export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() { return [] }
export function refreshAccount() { return null }
export function writeBackCredentials() { return true }
export function buildAccountLabels(creds) { return creds.map((_, i) => \`Account \${i + 1}\`) }`,
        "utf8",
      )
      await writeFile(
        tempBetas,
        `export function resetExcludedBetas() {}\n`,
        "utf8",
      )
      await writeFile(tempCredentials, rewritten, "utf8")

      const mod = await import(pathToFileURL(tempCredentials).href)
      mod.syncAuthJson({
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: Date.now() + 600_000,
      })

      const authPath = join(
        tempHome,
        ".local",
        "share",
        "opencode",
        "auth.json",
      )
      const stats = statSync(authPath)
      const mode = stats.mode & 0o777
      assert.equal(
        mode,
        0o600,
        `Expected file mode 0o600, got 0o${mode.toString(8)}`,
      )
    } finally {
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("tightens permissions on pre-existing auth.json from 0o644 to 0o600", async () => {
    if (process.platform === "win32") return

    const originalHome = process.env.HOME
    const tempHome = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-perms2-"),
    )
    process.env.HOME = tempHome

    try {
      // Create auth.json with permissive mode first
      const authDir = join(tempHome, ".local", "share", "opencode")
      mkdirSync(authDir, { recursive: true })
      const authPath = join(authDir, "auth.json")
      writeFileSync(authPath, "{}", { encoding: "utf-8", mode: 0o644 })
      chmodSync(authPath, 0o644) // Ensure 0o644 regardless of umask

      // Now call syncAuthJson which should tighten permissions
      const tempDir = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-sync2-"),
      )
      await copySiblingModules(tempDir)
      const tempCredentials = join(tempDir, "credentials.ts")
      const tempKeychain = join(tempDir, "keychain.ts")
      const tempBetas = join(tempDir, "betas.ts")
      const sourceCredentials = await readFile(
        new URL("./credentials.ts", import.meta.url),
        "utf8",
      )
      const rewritten = sourceCredentials.replace(
        /from\s+["']\.\/(\w+)\.js["']/g,
        'from "./1.ts"',
      )

      await writeFile(
        tempKeychain,
        `export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() { return [] }
export function refreshAccount() { return null }
export function writeBackCredentials() { return true }
export function buildAccountLabels(creds) { return creds.map((_, i) => \`Account \${i + 1}\`) }`,
        "utf8",
      )
      await writeFile(
        tempBetas,
        `export function resetExcludedBetas() {}\n`,
        "utf8",
      )
      await writeFile(tempCredentials, rewritten, "utf8")

      const mod = await import(pathToFileURL(tempCredentials).href)
      mod.syncAuthJson({
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: Date.now() + 600_000,
      })

      const stats = statSync(authPath)
      const mode = stats.mode & 0o777
      assert.equal(
        mode,
        0o600,
        `Expected tightened mode 0o600, got 0o${mode.toString(8)}`,
      )
    } finally {
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })
})

describe("refreshViaOAuth", () => {
  it("is exported as a function", () => {
    assert.equal(typeof refreshViaOAuth, "function")
  })
})

describe("refreshViaCli command shape", () => {
  it("uses the stable haiku alias, not a dated model ID", () => {
    const source = readFileSync(
      new URL("./credentials.ts", import.meta.url),
      "utf-8",
    )

    assert.match(source, /claude -p \. --model haiku/)
    assert.doesNotMatch(source, /claude-haiku-4-5-20250514/)
  })
})

describe("CLI refresh", () => {
  it("starts the CLI on the account's own config folder", async () => {
    const inherited = process.env.CLAUDE_CONFIG_DIR
    const dirs: string[] = []
    const g = globalThis as { __cliDirs?: string[] }
    try {
      const { credentialsModule } = await loadCredentialsWithCountingKeychain(1)
      g.__cliDirs = dirs
      process.env.CLAUDE_CONFIG_DIR = "/inherited"
      for (const [source, configDir] of [
        ["Claude Code-credentials", "/home/.claude"],
        ["Claude Code-credentials-00000000", "/home/.work/"],
      ])
        credentialsModule.refreshIfNeeded(
          {
            label: "a",
            source,
            configDir,
            credentials: {
              accessToken: "at",
              refreshToken: "rt",
              expiresAt: 1,
            },
          } as never,
          60_000,
          { session: true },
        )
      assert.deepEqual(dirs, ["unset", "/home/.work/"])
    } finally {
      delete g.__cliDirs
      if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = inherited
    }
  })
})
describe("parseOAuthResponse", () => {
  const now = 1_700_000_000_000
  const currentRefresh = "sk-ant-ort01-current"

  it("parses a valid OAuth response with all fields", () => {
    const raw = JSON.stringify({
      access_token: "sk-ant-oat01-new",
      refresh_token: "sk-ant-ort01-new",
      expires_in: 28800,
      token_type: "Bearer",
    })
    const result = parseOAuthResponse(raw, currentRefresh, now)
    assert.ok(result)
    assert.equal(result.accessToken, "sk-ant-oat01-new")
    assert.equal(result.refreshToken, "sk-ant-ort01-new")
    assert.equal(result.expiresAt, now + 28800 * 1000)
  })

  it("truncates fractional expires_in to integer milliseconds", () => {
    const expiresIn = 28_800.000_901_1
    const raw = JSON.stringify({
      access_token: "sk-ant-oat01-new",
      expires_in: expiresIn,
    })

    const result = parseOAuthResponse(raw, currentRefresh, now)

    assert.ok(result)
    assert.equal(result.expiresAt, Math.trunc(now + expiresIn * 1000))
    assert.equal(Number.isInteger(result.expiresAt), true)
  })

  it("returns null when access_token is missing", () => {
    const raw = JSON.stringify({ refresh_token: "rt", expires_in: 3600 })
    assert.equal(parseOAuthResponse(raw, currentRefresh, now), null)
  })

  it("returns null for an error response", () => {
    const raw = JSON.stringify({ error: "invalid_grant" })
    assert.equal(parseOAuthResponse(raw, currentRefresh, now), null)
  })

  it("falls back to current refresh token when response omits it", () => {
    const raw = JSON.stringify({
      access_token: "sk-ant-oat01-new",
      expires_in: 3600,
    })
    const result = parseOAuthResponse(raw, currentRefresh, now)
    assert.ok(result)
    assert.equal(result.refreshToken, currentRefresh)
  })

  it("defaults expires_in to 36000s (10h) when missing", () => {
    const raw = JSON.stringify({ access_token: "sk-ant-oat01-new" })
    const result = parseOAuthResponse(raw, currentRefresh, now)
    assert.ok(result)
    assert.equal(result.expiresAt, now + 36_000 * 1000)
  })

  it("returns null for invalid JSON", () => {
    assert.equal(parseOAuthResponse("not json {", currentRefresh, now), null)
  })

  it("returns null for empty string", () => {
    assert.equal(parseOAuthResponse("", currentRefresh, now), null)
  })
})

/** Pretends the named binaries exist on PATH. Hoisted: oxlint objects to
 * recreating it per call, and it holds no state. */
const fakeWhich = (present: string[]) => (b: string) =>
  present.includes(b) ? `/usr/bin/${b}` : null

describe("OAuth transport selection", () => {
  it("prefers curl, which needs no JS-in-argv quoting", () => {
    const t = resolvePostTransports(
      "/usr/bin/node",
      fakeWhich(["curl", "node"]),
    )
    assert.equal(t[0].name, "curl")
  })

  it("does not treat the opencode binary as a JS runtime", () => {
    // The actual failure: execFileSync(process.execPath, ["-e", script]) ran
    // opencode.exe -e <node script> and failed every single time.
    const opencode =
      "/opt/homebrew/Cellar/opencode/1.18.5/libexec/lib/node_modules/opencode-ai/bin/opencode.exe"
    const t = resolvePostTransports(opencode, fakeWhich(["curl"]))
    assert.deepEqual(
      t.map((x) => x.name),
      ["curl"],
    )
  })

  it("falls back to a runtime found on PATH when execPath is not one", () => {
    const t = resolvePostTransports(
      "/somewhere/opencode.exe",
      fakeWhich(["node"]),
    )
    assert.deepEqual(
      t.map((x) => x.name),
      ["path-runtime"],
    )
  })

  it("uses execPath directly when it really is a JS runtime", () => {
    for (const p of ["/usr/bin/node", "/opt/bun", "/x/node.exe", "/y/deno"]) {
      const t = resolvePostTransports(p, fakeWhich([]))
      assert.equal(t[0]?.name, "execPath", p)
    }
  })

  it("reports no transport rather than pretending, when nothing is available", () => {
    assert.deepEqual(
      resolvePostTransports("/x/opencode.exe", fakeWhich([])),
      [],
    )
  })

  it("orders curl ahead of the runtime when both exist", () => {
    const t = resolvePostTransports(
      "/usr/bin/node",
      fakeWhich(["curl", "node"]),
    )
    assert.deepEqual(
      t.map((x) => x.name),
      ["curl", "execPath"],
    )
  })
})

describe("renewal that ends without a token", () => {
  async function renew(opts: {
    spent?: boolean
    used?: number
    view?: object
    otherExpired?: boolean
    times?: number
  }) {
    const g = globalThis as { __cliDirs?: string[] }
    const dirs: string[] = []
    const originalHome = process.env.HOME
    try {
      const { credentialsModule } = await loadCredentialsWithCountingKeychain(1)
      const home = process.env.HOME!
      if (opts.used !== undefined) {
        const data = join(home, ".local/share/opencode/claude-auth")
        const now = Math.floor(Date.now() / 1000)
        const window = { utilization: opts.used, resetsAt: now + 3600 }
        mkdirSync(data, { recursive: true })
        writeFileSync(
          join(data, "quota.json"),
          JSON.stringify({
            a: { observedAt: now, fiveHour: window, sevenDay: window },
          }),
        )
      }
      if (opts.spent) {
        const config = join(home, ".config/opencode")
        const data = join(home, ".local/share/opencode/claude-auth")
        mkdirSync(config, { recursive: true })
        mkdirSync(data, { recursive: true })
        writeFileSync(
          join(config, "claude-auth.jsonc"),
          JSON.stringify({ useCredits: false }),
        )
        const now = Math.floor(Date.now() / 1000)
        writeFileSync(
          join(data, "quota.json"),
          JSON.stringify({
            a: {
              observedAt: now,
              fiveHour: { utilization: 1, resetsAt: now + 3600 },
            },
          }),
        )
      }
      const account = (source: string, expiresAt: number) => ({
        label: source,
        source,
        credentials: {
          accessToken: `token-${source}`,
          refreshToken: "",
          expiresAt,
        },
      })
      const a = account("a", 1)
      const b = account("b", opts.otherExpired ? 1 : Date.now() + 3_600_000)
      credentialsModule.initAccounts([a, b])
      g.__cliDirs = dirs
      const notices: string[] = []
      const { setNoticeSink } = (await import(
        pathToFileURL(join(home, "notify.ts")).href
      )) as typeof import("./notify.ts")
      setNoticeSink((n) => {
        if (n.kind === "refresh-failed") notices.push(n.reason)
      })
      let got
      for (let i = 0; i < (opts.times ?? 1); i++)
        got = credentialsModule.refreshIfNeeded(a, 60_000, opts.view ?? {})
      setNoticeSink(null)
      if (opts.times) return { notices }
      return { got: got?.accessToken, cliRuns: dirs.length }
    } finally {
      delete g.__cliDirs
      process.env.HOME = originalHome
    }
  }

  const session = { session: true }
  const ran = { got: "token-b", cliRuns: 1 }
  const held = { got: "token-b", cliRuns: 0 }

  it("lends a healthy account when the CLI leaves no new token", async () => {
    assert.deepEqual(await renew({ view: session }), ran)
  })

  it("does not run the CLI without a session when the quota is unknown or spent", async () => {
    assert.deepEqual(await renew({}), held)
    assert.deepEqual(await renew({ used: 1 }), held)
    assert.deepEqual(await renew({ view: {} }), held)
  })

  it("runs the CLI for a session that allows paid credit, and no other", async () => {
    assert.deepEqual(await renew({ view: session, used: 1 }), ran)
    for (const limit of [{ useCredits: false }, { neverPaid: true }])
      assert.deepEqual(
        await renew({ view: { ...session, ...limit } }),
        held,
        JSON.stringify(limit),
      )
  })

  it("runs the CLI in the background for an account with quota left", async () => {
    assert.deepEqual(await renew({ used: 0.5 }), ran)
  })

  it("says why once, and does not retry at once", async () => {
    const got = await renew({ otherExpired: true, times: 3 })
    assert.equal(got.notices?.length, 1)
    assert.match(got.notices![0]!, /could be billed/)
  })

  it("does not run the CLI for a spent account with paid credit off", async () => {
    assert.deepEqual(await renew({ spent: true }), {
      got: "token-b",
      cliRuns: 0,
    })
  })
})
