import assert from "node:assert/strict"
import {
  existsSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  readdirSync,
} from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { before, describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { modelLiteral, setJsoncValue } from "./config-edit.ts"
import { recordStep } from "./models.ts"

interface ClaudeCredentials {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

type TestAuthLoader = (
  getAuth: () => Promise<{
    type: "oauth"
    refresh: string
    access: string
    expires: number
  }>,
  provider: { models: Record<string, { cost?: unknown }> },
) => Promise<{
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}>

interface Account {
  label: string
  source: string
  credentials: ClaudeCredentials
}

// Mirrors authorize()'s account-resolution logic
function resolveAccount(
  accounts: Account[],
  selectedSource: string | undefined,
): Account {
  const found = accounts.find((a) => a.source === selectedSource)
  return found ?? accounts[0]
}

// Mirrors the select prompt options builder
function buildSelectOptions(
  accounts: Account[],
  activeSource: string,
): Array<{ label: string; value: string; hint?: string }> {
  return accounts.map((a) => ({
    label: a.label,
    value: a.source,
    hint: a.source === activeSource ? "active" : undefined,
  }))
}

// Mirrors syncToPath logic
function syncToPath(
  authPath: string,
  creds: ClaudeCredentials,
  fs: {
    existsSync: (p: string) => boolean
    readFileSync: (p: string, enc: string) => string
    writeFileSync: (p: string, data: string, enc: string) => void
    mkdirSync: (p: string, opts: object) => void
    dirname: (p: string) => string
  },
): void {
  let auth: Record<string, unknown> = {}
  if (fs.existsSync(authPath)) {
    const raw = fs.readFileSync(authPath, "utf-8").trim()
    if (raw) {
      try {
        auth = JSON.parse(raw)
      } catch {
        // Malformed file, start fresh
      }
    }
  }
  auth.anthropic = {
    type: "oauth",
    access: creds.accessToken,
    refresh: creds.refreshToken,
    expires: creds.expiresAt,
  }
  const dir = fs.dirname(authPath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(authPath, JSON.stringify(auth, null, 2), "utf-8")
}

// Mirrors refreshIfNeeded expiry logic
function refreshIfNeeded(
  creds: ClaudeCredentials,
  nowMs: number,
): "fresh" | "expired" {
  return creds.expiresAt > nowMs + 60_000 ? "fresh" : "expired"
}

// Mirrors the authorize() callback return shape
function buildAuthorizeResult(account: Account) {
  const creds = account.credentials
  return {
    url: "",
    instructions: `Using ${account.label} — credentials loaded from macOS Keychain.`,
    method: "auto" as const,
    async callback() {
      return {
        type: "success" as const,
        provider: "anthropic",
        access: creds.accessToken,
        refresh: creds.refreshToken,
        expires: creds.expiresAt,
      }
    },
  }
}

// Derived, not hand-listed. These tests import index.ts from a temp directory, so
// every module it can reach must be copied there. A hand-maintained list rots
// silently: adding a module index.ts imports made 27 tests report as "cancelled"
// with only an ERR_MODULE_NOT_FOUND for the temp path to go on. That happened
// three times before this was derived.
//
// keychain.ts is copied too, but callers overwrite it with a stub afterwards, so
// the stub still wins.
/**
 * These tests stub globalThis.fetch and count calls, so any ambient plugin
 * setting that causes init-time network activity corrupts them. Someone with
 * CLAUDE_AUTH_QUOTA_PROBE=1 exported -- a reasonable thing to have -- saw four
 * unrelated failures. Tests own their environment; opt-in behaviour is enabled
 * explicitly by the tests that want it.
 */
for (const key of [
  "CLAUDE_AUTH_QUOTA_PROBE",
  "CLAUDE_AUTH_DEBUG_EVENTS",
  "CLAUDE_AUTH_ACCOUNT_LABEL",
]) {
  delete process.env[key]
}

// Recursive: modules live in domain folders (balance/, ui/) as well as beside
// index.ts, and a non-recursive read silently omitted them — which is this very
// failure mode a fourth time, now with subdirectories instead of a new file.
// Paths are kept relative so the temp copy mirrors the real tree exactly.
function collectSourceFiles(dir = "."): string[] {
  const out: string[] = []
  for (const entry of readdirSync(new URL(`./${dir}/`, import.meta.url), {
    withFileTypes: true,
  })) {
    const rel = dir === "." ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...collectSourceFiles(rel))
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
      out.push(rel)
  }
  return out
}

const SOURCE_FILES = collectSourceFiles()

// Most tests import their own copy of the source, over 200 copies in all, and node strips the
// types of every file of each. Strip each distinct text once; every copy still runs on its own.
const stripped = new Map<string, string>()
registerHooks({
  load(url, context, nextLoad) {
    if (!/\/opencode-claude-auth-[^/]*\/.*\.ts$/.test(url))
      return nextLoad(url, context)
    const text = readFileSync(new URL(url), "utf8")
    const source = stripped.get(text) ?? stripTypeScriptTypes(text)
    stripped.set(text, source)
    return { format: "module", source, shortCircuit: true }
  },
})

async function copySourceFiles(
  tempDir: string,
  opts?: { oauthTokenUrl?: string },
): Promise<void> {
  await Promise.all(
    SOURCE_FILES.map(async (file) => {
      let source = await readFile(new URL(`./${file}`, import.meta.url), "utf8")
      source = source.replace(
        /from\s+["']\.\/([\w-]+)\.js["']/g,
        'from "./1.ts"',
      )
      if (opts?.oauthTokenUrl && file === "credentials.ts") {
        // Point the OAuth refresh subprocess at a local test server so the
        // real refreshViaOAuth path runs offline.
        source = source.replace(
          "https://claude.ai/v1/oauth/token",
          opts.oauthTokenUrl,
        )
      }
      const dest = join(tempDir, file)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, source, "utf8")
    }),
  )
}

async function loadHelpersWithCountingKeychain(
  initialExpiresAt: number,
  options: { oauthTokenUrl?: string; throwOnReload?: boolean } = {},
): Promise<{
  helpersModule: typeof import("./index.ts")
  keychainModule: {
    __getReadCount: () => number
    __setCredentials: (c: ClaudeCredentials) => void
  }
}> {
  const tempDir = await mkdtemp(join(tmpdir(), "opencode-claude-auth-cache-"))
  const tempKeychain = join(tempDir, "keychain.ts")

  await copySourceFiles(tempDir, options)
  if (options.throwOnReload) {
    const tempCredentials = join(tempDir, "credentials.ts")
    const reloadSignature =
      "export function reloadCredentialsFromSource(\n  account: ClaudeAccount | null = getActiveAccount(),\n): ClaudeCredentials | null {"
    const credentialsSource = await readFile(tempCredentials, "utf8")
    assert.ok(credentialsSource.includes(reloadSignature))
    await writeFile(
      tempCredentials,
      credentialsSource.replace(
        reloadSignature,
        `${reloadSignature}\n  throw new Error("forced reload failure")`,
      ),
      "utf8",
    )
  }
  await writeFile(
    tempKeychain,
    `let readCount = 0
let credentials = {
  accessToken: "token",
  refreshToken: "refresh",
  expiresAt: ${initialExpiresAt}
}

export const PRIMARY_SERVICE = "Claude Code-credentials"

export function readAllClaudeAccounts() {
  readCount += 1
  return [{ label: "Account 1", source: "Claude Code-credentials", credentials }]
}

export function refreshAccount(source) {
  readCount += 1
  return credentials
}

export function writeBackCredentials() { return true }

export function buildAccountLabels(creds) {
  return creds.map((_, i) => \`Account \${i + 1}\`)
}

export function __getReadCount() {
  return readCount
}

export function __setCredentials(c) {
  credentials = c
}
`,
    "utf8",
  )

  const [helpersModule, keychainModule] = await Promise.all([
    import(pathToFileURL(join(tempDir, "index.ts")).href),
    import(pathToFileURL(tempKeychain).href),
  ])

  return {
    helpersModule,
    keychainModule: keychainModule as {
      __getReadCount: () => number
      __setCredentials: (c: ClaudeCredentials) => void
    },
  }
}

/**
 * Fake keychain with TWO accounts, used to regression-test the proactive
 * refresh timer's account resolution (bug: it used to read the closure-
 * captured `accounts[0]` instead of the currently active account after a
 * switch). Both accounts get `refreshToken: ""` so `refreshViaOAuth()`'s
 * `if (creds.refreshToken)` guard skips it entirely — no real network call
 * — and the refresh cascade falls straight through to the CLI fallback
 * (which fails fast with ENOENT since `claude` isn't installed in test
 * envs) and finally to the mocked `refreshAccount(source)`, which is what
 * actually determines success/failure here.
 */
async function loadHelpersWithMultiAccountKeychain(opts: {
  aExpiresAt: number
  bExpiresAt: number
  bRefreshResult: "success" | "fail"
  aRefreshes?: boolean
  sources?: readonly [string, string]
  withC?: boolean
}): Promise<{
  helpersModule: typeof import("./index.ts")
  tempDir: string
}> {
  const [a, b] = opts.sources ?? ["acct-a", "acct-b"]
  const tempDir = await mkdtemp(
    join(tmpdir(), "opencode-claude-auth-multi-acct-"),
  )
  const tempKeychain = join(tempDir, "keychain.ts")

  await copySourceFiles(tempDir)
  await writeFile(
    tempKeychain,
    `let credsA = { accessToken: "token-a", refreshToken: "", expiresAt: ${opts.aExpiresAt} }
let credsB = { accessToken: "token-b", refreshToken: "", expiresAt: ${opts.bExpiresAt} }

export function readAllClaudeAccounts() {
  return [
    { label: "Account 1", source: "${a}", credentials: credsA },
    { label: "Account 2", source: "${b}", credentials: credsB },
    ${opts.withC ? `{ label: "Account 3", source: "acct-c", credentials: { accessToken: "token-c", refreshToken: "", expiresAt: ${opts.aExpiresAt > Date.now() ? opts.aExpiresAt : Date.now() + 8 * 3600_000} } },` : ""}
  ]
}

export function refreshAccount(source) {
  if (source === "${a}" && ${opts.aRefreshes === true}) {
    credsA = { ...credsA, accessToken: "token-a-refreshed" }
    return credsA
  }
  if (source !== "${b}") return null
  ${
    opts.bRefreshResult === "success"
      ? `credsB = { accessToken: "token-b-refreshed", refreshToken: "", expiresAt: Date.now() + 10 * 60 * 60 * 1000 }
  return credsB`
      : `return null`
  }
}

export function writeBackCredentials() { return true }
export function buildAccountLabels(creds) { return creds.map((_, i) => \`Account \${i + 1}\`) }
export const PRIMARY_SERVICE = "Claude Code-credentials"
`,
    "utf8",
  )

  const helpersModule = await import(
    pathToFileURL(join(tempDir, "index.ts")).href
  )

  return { helpersModule, tempDir }
}

function makeCreds(overrides?: Partial<ClaudeCredentials>): ClaudeCredentials {
  return {
    accessToken: "sk-ant-test-access",
    refreshToken: "sk-ant-test-refresh",
    expiresAt: Date.now() + 300_000,
    ...overrides,
  }
}

const accounts: Account[] = [
  {
    label: "Account 1",
    source: "Claude Code-credentials",
    credentials: makeCreds({ accessToken: "at-1" }),
  },
  {
    label: "Account 2",
    source: "Claude Code-credentials-b28bbb7c",
    credentials: makeCreds({ accessToken: "at-2" }),
  },
  {
    label: "Account 3",
    source: "Claude Code-credentials-abc123",
    credentials: makeCreds({ accessToken: "at-3" }),
  },
]

const realFs = {
  existsSync: (p: string) => {
    try {
      readFileSync(p)
      return true
    } catch {
      return false
    }
  },
  readFileSync: (p: string, _enc: string) => readFileSync(p, "utf-8"),
  writeFileSync: (p: string, data: string, _enc: string) =>
    writeFileSync(p, data, "utf-8"),
  mkdirSync: (p: string, opts: object) =>
    mkdirSync(p, opts as Parameters<typeof mkdirSync>[1]),
  dirname: (p: string) => dirname(p),
}

let helpers: typeof import("./index.ts")

describe("exported helpers", () => {
  before(async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "opencode-claude-auth-"))
    const tempKeychain = join(tempDir, "keychain.ts")

    await copySourceFiles(tempDir)
    await writeFile(
      tempKeychain,
      `export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() { return [{ label: "Account 1", source: "Claude Code-credentials", credentials: { accessToken: "token", refreshToken: "refresh", expiresAt: 1 } }] }
export function refreshAccount() { return null }
export function writeBackCredentials() { return true }
export function buildAccountLabels(creds) { return creds.map((_, i) => \`Account \${i + 1}\`) }
`,
      "utf8",
    )

    helpers = await import(pathToFileURL(join(tempDir, "index.ts")).href)
  })

  // Regression: a forwarded content-length described the body before the
  // context-editing and cache-TTL rewrites changed its size.
  it("buildRequestHeaders drops length and encoding of the original body", () => {
    const h = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: { "content-length": "10", "content-encoding": "gzip" } },
      "token",
      "claude-sonnet-4-6",
    )
    assert.equal(h.get("content-length"), null)
    assert.equal(h.get("content-encoding"), null)
  })

  it("buildRequestHeaders sets auth headers and strips x-api-key", () => {
    const headers = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      {
        headers: {
          "anthropic-beta": "custom-beta",
          "x-api-key": "old-key",
          "x-custom": "keep-me",
        },
      },
      "access-token",
      "claude-sonnet-4-6",
    )

    assert.equal(headers.get("authorization"), "Bearer access-token")
    assert.equal(headers.get("anthropic-version"), "2023-06-01")
    assert.equal(headers.get("x-api-key"), null)
    assert.equal(headers.get("x-custom"), "keep-me")
    assert.ok(headers.get("anthropic-beta")?.includes("custom-beta"))
    assert.ok(
      headers.get("anthropic-beta")?.includes("advisor-tool-2026-03-01"),
    )
    assert.equal(
      headers.get("anthropic-dangerous-direct-browser-access"),
      "true",
    )
    assert.equal(headers.get("x-stainless-lang"), "js")
    assert.equal(headers.get("x-stainless-runtime"), "node")
    assert.equal(
      headers.get("x-anthropic-billing-header"),
      null,
      "Billing header should not be set as HTTP header (it is injected into system array by transformBody)",
    )
    assert.ok(
      headers.get("x-client-request-id"),
      "Expected x-client-request-id to be set",
    )
    assert.match(
      headers.get("x-client-request-id")!,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      "x-client-request-id should be a UUID",
    )
    assert.ok(
      headers.get("x-claude-code-session-id"),
      "Expected X-Claude-Code-Session-Id to be set",
    )
    assert.match(
      headers.get("x-claude-code-session-id")!,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      "X-Claude-Code-Session-Id should be a UUID",
    )
  })

  it("x-client-request-id is unique per call", () => {
    const h1 = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token",
      "claude-sonnet-4-6",
    )
    const h2 = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token",
      "claude-sonnet-4-6",
    )
    assert.notEqual(
      h1.get("x-client-request-id"),
      h2.get("x-client-request-id"),
      "Each call should produce a unique x-client-request-id",
    )
  })

  it("X-Claude-Code-Session-Id is stable across calls", () => {
    const h1 = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token",
      "claude-sonnet-4-6",
    )
    const h2 = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token",
      "claude-sonnet-4-6",
    )
    assert.equal(
      h1.get("x-claude-code-session-id"),
      h2.get("x-claude-code-session-id"),
      "Session ID should be stable within the same process",
    )
  })

  it("billing header is no longer set as HTTP header", () => {
    const headers = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token",
      "claude-opus-4-1",
    )
    assert.equal(
      headers.get("x-anthropic-billing-header"),
      null,
      "Billing header moved from HTTP headers to system array",
    )
  })

  it("buildRequestHeaders uses ANTHROPIC_CLI_VERSION for user-agent", () => {
    process.env.ANTHROPIC_CLI_VERSION = "9.9.9"
    try {
      const headers = helpers.buildRequestHeaders(
        "https://api.anthropic.com/v1/messages",
        { headers: {} },
        "token",
        "claude-sonnet-4-6",
      )
      assert.ok(
        headers.get("user-agent")?.includes("9.9.9"),
        `Expected user-agent to include 9.9.9, got: ${headers.get("user-agent")}`,
      )
      assert.ok(headers.get("user-agent")?.includes("sdk-cli"))
    } finally {
      delete process.env.ANTHROPIC_CLI_VERSION
    }
  })

  it("buildRequestHeaders uses ANTHROPIC_USER_AGENT when set", () => {
    process.env.ANTHROPIC_USER_AGENT = "custom-agent/1.0"
    try {
      const headers = helpers.buildRequestHeaders(
        "https://api.anthropic.com/v1/messages",
        { headers: {} },
        "token",
        "claude-sonnet-4-6",
      )
      assert.equal(headers.get("user-agent"), "custom-agent/1.0")
    } finally {
      delete process.env.ANTHROPIC_USER_AGENT
    }
  })

  it("ANTHROPIC_CLI_VERSION overrides version in billing header (via transformBody)", () => {
    process.env.ANTHROPIC_CLI_VERSION = "9.9.9"
    try {
      // The billing header is now computed and injected by transformBody,
      // so we test via transformBody rather than buildRequestHeaders
      const { transformBody } = helpers
      const body = JSON.stringify({
        system: [{ type: "text", text: "test" }],
        messages: [{ role: "user", content: "hey" }],
      })
      const result = transformBody(body)
      assert.ok(typeof result === "string")
      const parsed = JSON.parse(result as string) as {
        system: Array<{ text: string }>
      }
      const billing = parsed.system[0].text
      assert.ok(
        billing.includes("cc_version=9.9.9"),
        `Expected billing header to include 9.9.9, got: ${billing}`,
      )
      assert.ok(
        billing.includes("cc_entrypoint=sdk-cli"),
        `Expected billing header to include sdk-cli, got: ${billing}`,
      )
    } finally {
      delete process.env.ANTHROPIC_CLI_VERSION
    }
  })

  it("buildRequestHeaders preserves provided stainless headers", () => {
    const headers = helpers.buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      {
        headers: {
          "x-stainless-runtime": "custom-runtime",
        },
      },
      "token",
      "claude-sonnet-4-6",
    )
    assert.equal(headers.get("x-stainless-runtime"), "custom-runtime")
  })

  // Regression: a spent pool surfaced the server's retry-after (896s) and its
  // generic message, hiding when an account was really back and ignoring an
  // account freed or added meanwhile.
  // Regression: the server's "usage limit" wording, kept in the body as
  // upstream_message, made OpenCode classify the 429 as quota exhaustion,
  // which it never retries: the turn failed with no auto retry.
  it("withSpentRetry asks OpenCode to retry and reads as a rate limit", async () => {
    const res = new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Claude AI usage limit reached; quota exceeded",
        },
      }),
      {
        status: 429,
        headers: { "retry-after": "896", "content-length": "99" },
      },
    )
    const { response: out, upstream } = await helpers.withSpentRetry(res, {
      retryAfterS: 60,
      message: "Every account is spent. Next back: Alt 2 at 20:50",
    })
    assert.equal(out.status, 429)
    assert.equal(out.headers.get("retry-after"), "60")
    assert.equal(out.headers.get("x-should-retry"), "true")
    assert.equal(out.headers.get("content-length"), null)
    const text = await out.text()
    // OpenCode 2.2.x's quota-exhaustion pattern: a match makes a 429 final.
    const quotaWording =
      /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|budget exceeded|usage limit|limit exhausted|package has expired|plan does not yet include/i
    assert.doesNotMatch(text, quotaWording)
    const body = JSON.parse(text) as {
      error: { type: string; message: string }
    }
    assert.equal(body.error.type, "rate_limit_error")
    assert.equal(
      body.error.message,
      "Every account is spent. Next back: Alt 2 at 20:50",
    )
    assert.equal(upstream, "Claude AI usage limit reached; quota exceeded")
  })

  it("fetchWithRetry retries on 429 and succeeds", async () => {
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      if (callCount === 1)
        return Promise.resolve(new Response("rate limited", { status: 429 }))
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      3,
      mockFetch,
    )
    assert.equal(res.status, 200)
    assert.equal(callCount, 2)
  })

  it("fetchWithRetry retries on 529 and succeeds", async () => {
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      if (callCount === 1)
        return Promise.resolve(new Response("overloaded", { status: 529 }))
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      3,
      mockFetch,
    )
    assert.equal(res.status, 200)
    assert.equal(callCount, 2)
  })

  it("fetchWithRetry returns non-retryable errors immediately", async () => {
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      return Promise.resolve(new Response("bad request", { status: 400 }))
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      3,
      mockFetch,
    )
    assert.equal(res.status, 400)
    assert.equal(callCount, 1)
  })

  it("fetchWithRetry gives up after max retries", async () => {
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      return Promise.resolve(new Response("rate limited", { status: 429 }))
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      2,
      mockFetch,
    )
    assert.equal(res.status, 429)
    assert.equal(callCount, 2)
  })

  it("fetchWithRetry respects retry-after header", async () => {
    const start = Date.now()
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve(
          new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "1" },
          }),
        )
      }
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch
    await helpers.fetchWithRetry("https://example.com", {}, 3, mockFetch)
    const elapsed = Date.now() - start
    assert.ok(elapsed >= 900, `Expected at least 900ms delay, got ${elapsed}ms`)
  })

  it("fetchWithRetry returns immediately when retry-after exceeds max delay cap", async () => {
    // A retry-after of 31s (31,000ms) exceeds the 30,000ms cap and signals a
    // quota/usage-limit reset, not a transient rate limit. The function must
    // return the error response immediately rather than waiting and hanging.
    const start = Date.now()
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      return Promise.resolve(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "31" },
        }),
      )
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      3,
      mockFetch,
    )
    const elapsed = Date.now() - start
    assert.equal(res.status, 429)
    assert.equal(callCount, 1, "should not retry when delay exceeds cap")
    assert.ok(elapsed < 5000, `Expected immediate return, got ${elapsed}ms`)
  })

  it("fetchWithRetry respects OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS env override", async () => {
    // Override the cap below the natural retry-after delay so the env var
    // demonstrably changes behaviour: a `retry-after: 1` produces a 1000ms
    // delay, which exceeds the 500ms override cap, so the function must
    // bail immediately. Without the override the default 30s cap would
    // permit the retry and elapsed would be ~1000ms — the gap is what
    // proves the env var took effect.
    process.env.OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS = "500"
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      return Promise.resolve(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "1" },
        }),
      )
    }) as unknown as typeof fetch
    try {
      const start = Date.now()
      const res = await helpers.fetchWithRetry(
        "https://example.com",
        {},
        3,
        mockFetch,
      )
      const elapsed = Date.now() - start
      assert.equal(res.status, 429)
      assert.equal(
        callCount,
        1,
        "should not retry when delay exceeds env-override cap",
      )
      assert.ok(elapsed < 500, `expected immediate return, got ${elapsed}ms`)
    } finally {
      delete process.env.OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS
    }
  })

  it("fetchWithRetry still retries when retry-after is within the delay cap", async () => {
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve(
          new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "1" },
          }),
        )
      }
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch
    const res = await helpers.fetchWithRetry(
      "https://example.com",
      {},
      3,
      mockFetch,
    )
    assert.equal(res.status, 200)
    assert.equal(callCount, 2, "should retry when delay is within cap")
  })

  it("fetchWithRetry falls back to default delay when retry-after is non-numeric", async () => {
    const start = Date.now()
    let callCount = 0
    const mockFetch = (() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve(
          new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "not-a-number" },
          }),
        )
      }
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as unknown as typeof fetch
    await helpers.fetchWithRetry("https://example.com", {}, 3, mockFetch)
    const elapsed = Date.now() - start
    // Default delay for first retry (i=0) is (0+1)*2000 = 2000ms
    assert.ok(
      elapsed >= 1900,
      `Expected at least 1900ms fallback delay, got ${elapsed}ms`,
    )
  })

  it("system transform does not inject when system already contains prefix", async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const plugin = await helpers.default({} as never)
      assert.equal(
        typeof plugin["experimental.chat.system.transform"],
        "function",
      )

      const transform = plugin["experimental.chat.system.transform"] as (
        input: { model?: { providerID?: string } },
        output: { system: string[] },
      ) => Promise<void>

      const prefixed =
        "You are Claude Code, Anthropic's official CLI for Claude.\n\nExisting"
      const output = { system: [prefixed] }

      await transform({ model: { providerID: "anthropic" } }, output)

      assert.deepEqual(output.system, [prefixed])
    } finally {
      globalThis.setTimeout = originalSetTimeout
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("system transform injects prefix at most once when already present", async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const plugin = await helpers.default({} as never)
      const transform = plugin["experimental.chat.system.transform"] as (
        input: { model?: { providerID?: string } },
        output: { system: string[] },
      ) => Promise<void>

      const output = {
        system: [
          "Existing instruction",
          "You are Claude Code, Anthropic's official CLI for Claude.\n\nAlready present",
        ],
      }

      await transform({ model: { providerID: "anthropic" } }, output)

      const occurrences = output.system
        .join("\n")
        .match(/You are Claude Code, Anthropic's official CLI for Claude\./g)
      assert.equal(occurrences?.length, 1)
    } finally {
      globalThis.setTimeout = originalSetTimeout
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("plugin calls unref on the sync interval timer", async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome

    let unrefCalled = false
    const fakeTimer = {
      unref() {
        unrefCalled = true
      },
    }
    globalThis.setTimeout = (() => fakeTimer) as unknown as typeof setTimeout

    try {
      await helpers.default({} as never)
      assert.ok(unrefCalled, "Expected .unref() to be called on the sync timer")
    } finally {
      globalThis.setTimeout = originalSetTimeout
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("proactive refresh timer targets the ACTIVE account after a switch, not accounts[0]", async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalDebug = process.env.CLAUDE_AUTH_DEBUG
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    const debugLogPath = join(tempHome, "debug.log")
    process.env.HOME = tempHome
    // Capture the timer's own log ("proactive_refresh_check") so we can
    // assert which account it resolved to. The CLAUDE_AUTH_DEBUG env
    // routes logs to a file (see logger.ts).
    process.env.CLAUDE_AUTH_DEBUG = debugLogPath

    let tickCallback: (() => void) | undefined
    globalThis.setTimeout = ((cb: () => void) => {
      tickCallback = cb
      return { unref() {} }
    }) as unknown as typeof setTimeout

    try {
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        // accounts[0] ("acct-a") — far from expiry. The pre-fix code used
        // THIS account's expiry to decide whether to take the proactive
        // branch at all, regardless of which account is actually active.
        aExpiresAt: Date.now() + 10 * 60 * 60 * 1000,
        // Active account after the switch below — within the 1h proactive
        // window but past the 60s reactive threshold, so authorize()'s own
        // getCachedCredentials() call must NOT refresh it (isolating the
        // timer as the only thing that triggers a refresh here).
        bExpiresAt: Date.now() + 10 * 60 * 1000,
        bRefreshResult: "success",
      })

      const plugin = await helpersModule.default({} as never)
      assert.ok(
        tickCallback,
        "Expected the scheduler to capture the tick callback",
      )

      const typedPlugin = plugin as {
        auth?: {
          methods?: Array<{
            authorize?: (i: { account?: string }) => Promise<unknown>
          }>
        }
      }
      await typedPlugin.auth!.methods![0]!.authorize!({ account: "acct-b" })

      // Truncate the log so we only inspect entries produced by the tick.
      await writeFile(debugLogPath, "", "utf-8")

      // Fire the timer tick manually — this is the only thing that should
      // trigger a refresh in this scenario.
      tickCallback!()

      const logs = await readFile(debugLogPath, "utf-8")
      // The fix: timer's proactive_refresh_check should reference the
      // ACTIVE account (acct-b), not the closure-captured accounts[0]
      // (acct-a). With the accounts[0] bug, the log would show
      // "source":"acct-a" here.
      const proactiveCheckEntries = logs
        .split("\n")
        .filter((line) => line.includes("proactive_refresh_check"))
      assert.ok(
        proactiveCheckEntries.length > 0,
        `Expected proactive_refresh_check log entry, got log: ${logs}`,
      )
      assert.ok(
        proactiveCheckEntries.some((l) => l.includes('"source":"acct-b"')),
        `Timer should resolve ACTIVE account (acct-b) after switch, not ` +
          `accounts[0] (acct-a). Log: ${logs}`,
      )
      assert.ok(
        !proactiveCheckEntries.some((l) => l.includes('"source":"acct-a"')),
        "Timer should NOT be checking accounts[0] after switch. " +
          `Log: ${logs}`,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
      if (originalDebug === undefined) {
        delete process.env.CLAUDE_AUTH_DEBUG
      } else {
        process.env.CLAUDE_AUTH_DEBUG = originalDebug
      }
    }
  })

  it("proactive refresh timer warns at most once per outage (no spam on repeated failures)", async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalWarn = console.warn
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome

    let tickCallback: (() => void) | undefined
    globalThis.setTimeout = ((cb: () => void) => {
      tickCallback = cb
      return { unref() {} }
    }) as unknown as typeof setTimeout

    const warnMessages: string[] = []
    console.warn = ((...args: unknown[]) => {
      warnMessages.push(String(args[0]))
    }) as typeof console.warn

    try {
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        // Set acct-a to ALREADY EXPIRED so upstream's tryFallbackAccount
        // cannot borrow its creds when acct-b's refresh fails. Without
        // this, the new fallback would return acct-a's still-valid creds
        // and refreshIfNeeded would return non-null — making the warn
        // path unreachable and the latch untestable.
        aExpiresAt: Date.now() - 60_000,
        bExpiresAt: Date.now() + 10 * 60 * 1000,
        bRefreshResult: "fail",
      })

      const plugin = await helpersModule.default({} as never)
      assert.ok(tickCallback)

      const typedPlugin = plugin as {
        auth?: {
          methods?: Array<{
            authorize?: (i: { account?: string }) => Promise<unknown>
          }>
        }
      }
      await typedPlugin.auth!.methods![0]!.authorize!({ account: "acct-b" })

      warnMessages.length = 0 // ignore any warnings emitted during init/authorize

      // Simulate 3 consecutive failed sync ticks (15 minutes of downtime).
      tickCallback!()
      tickCallback!()
      tickCallback!()

      const proactiveWarnings = warnMessages.filter((m) =>
        m.includes("Proactive token refresh failed"),
      )
      assert.equal(
        proactiveWarnings.length,
        1,
        `Expected exactly 1 warning across 3 failed ticks (latched), got ${proactiveWarnings.length}`,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
      console.warn = originalWarn
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("loads credentials on the first request after start-up timed out", async () => {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const originalWarn = console.warn
    process.env.HOME = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-home-"),
    )
    console.warn = () => {}

    try {
      const tempDir = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-slow-"),
      )
      await copySourceFiles(tempDir)
      await writeFile(
        join(tempDir, "keychain.ts"),
        `import { KeychainTimeoutError } from "./keychain-timeouts.ts"
let reads = 0
const credentials = { accessToken: "late", refreshToken: "r", expiresAt: ${Date.now() + 3_600_000} }
export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() {
  if (++reads <= 4) throw new KeychainTimeoutError(PRIMARY_SERVICE)
  return [{ label: "Account 1", source: PRIMARY_SERVICE, credentials }]
}
export function refreshAccount() { return credentials }
export function writeBackCredentials() { return true }
export function buildAccountLabels(c) { return c.map(() => "Account 1") }
`,
        "utf8",
      )
      const module = (await import(
        pathToFileURL(join(tempDir, "index.ts")).href
      )) as typeof import("./index.ts")
      let authorization: string | null = null
      globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization")
        return new Response("ok")
      }) as typeof fetch

      const plugin = await module.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      await authConfig.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
      })
      assert.equal(authorization, "Bearer late")
    } finally {
      globalThis.fetch = originalFetch
      console.warn = originalWarn
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("does not renew a spent account through the CLI when a quick_task finishes a timed-out start-up", async () => {
    const originalHome = process.env.HOME
    const originalPath = process.env.PATH
    const originalFetch = globalThis.fetch
    const originalWarn = console.warn
    const home = await mkdtemp(join(tmpdir(), "opencode-claude-auth-late-"))
    process.env.HOME = home
    process.env.PATH = home // only the stand-in `claude` below
    console.warn = () => {}

    try {
      const data = join(home, ".local/share/opencode/claude-auth")
      await mkdir(data, { recursive: true })
      await writeFile(
        join(data, "quota.json"),
        JSON.stringify({
          "Claude Code-credentials": {
            observedAt: Math.floor(Date.now() / 1000),
            fiveHour: {
              utilization: 1,
              resetsAt: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        }),
      )
      const cli = join(home, "cli-runs")
      await writeFile(
        join(home, "claude"),
        `#!/bin/sh\n[ "$1" = --version ] || echo x >> "${cli}"\nexit 1\n`,
        { mode: 0o755 },
      )
      const tempDir = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-slow-"),
      )
      await copySourceFiles(tempDir)
      await writeFile(
        join(tempDir, "keychain.ts"),
        `import { KeychainTimeoutError } from "./keychain-timeouts.ts"
let reads = 0
const credentials = { accessToken: "old", refreshToken: "", expiresAt: 1 }
export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() {
  if (++reads <= 4) throw new KeychainTimeoutError(PRIMARY_SERVICE)
  return [{ label: "Account 1", source: PRIMARY_SERVICE, credentials }]
}
export function refreshAccount() { return null }
export function writeBackCredentials() { return true }
export function buildAccountLabels(c) { return c.map(() => "Account 1") }
`,
        "utf8",
      )
      const module = (await import(
        pathToFileURL(join(tempDir, "index.ts")).href
      )) as typeof import("./index.ts")
      globalThis.fetch = (async () => new Response("ok")) as typeof fetch

      const plugin = await module.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      await authConfig
        .fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-claude-auth-session": "s",
            "x-claude-auth-agent": "quick_task",
          },
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
        })
        .catch(() => {})
      assert.equal(await readFile(cli, "utf8").catch(() => ""), "")
    } finally {
      globalThis.fetch = originalFetch
      console.warn = originalWarn
      process.env.PATH = originalPath
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("a rescan keeps a known account whose entry timed out", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "opencode-claude-auth-scan-"))
    await copySourceFiles(tempDir)
    await writeFile(
      join(tempDir, "keychain.ts"),
      `import { timedOutSources } from "./keychain-timeouts.ts"
const account = (source) => ({ label: source, source, credentials: { accessToken: "a", refreshToken: "r", expiresAt: 1 } })
export const PRIMARY_SERVICE = "Claude Code-credentials"
export function readAllClaudeAccounts() {
  timedOutSources.add("slow")
  return [account("quick")]
}
export function refreshAccount() { return null }
export function writeBackCredentials() { return true }
export function buildAccountLabels(c) { return c.map(() => "Account") }
`,
      "utf8",
    )
    const credentials = (await import(
      pathToFileURL(join(tempDir, "credentials.ts")).href
    )) as typeof import("./credentials.ts")
    const known = (source: string) => ({
      label: source,
      source,
      credentials: { accessToken: "a", refreshToken: "r", expiresAt: 1 },
    })
    credentials.initAccounts([known("quick"), known("slow"), known("removed")])

    assert.deepEqual(
      credentials.refreshAccountsList(true).map((x) => x.source),
      ["quick", "slow"],
    )
  })

  it("auth fetch forwards original input URL unchanged", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    let forwardedInput: RequestInfo | URL | undefined

    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        forwardedInput = input
        return new Response("ok")
      }) as typeof fetch

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      assert.equal(typeof typedPlugin.auth?.loader, "function")
      const cost = { input: 1, output: 5, cache: { read: 0.1, write: 1.25 } }
      const models = { "claude-haiku-4-5": { cost: structuredClone(cost) } }
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models },
      )
      assert.deepEqual(models["claude-haiku-4-5"].cost, cost)

      const originalInput = "https://api.anthropic.com/v1/messages"
      await authConfig.fetch(originalInput, {
        method: "POST",
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
      })

      assert.equal(forwardedInput, `${originalInput}?beta=true`)
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("auth fetch reloads the source and retries once with a rotated token", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    const authorizationHeaders: string[] = []

    try {
      const { helpersModule, keychainModule } =
        await loadHelpersWithCountingKeychain(Date.now() + 10 * 60_000)
      globalThis.fetch = (async (_input, init) => {
        authorizationHeaders.push(
          new Headers(init?.headers).get("authorization") ?? "",
        )
        return authorizationHeaders.length === 1
          ? new Response("revoked", { status: 401 })
          : new Response("ok", { status: 200 })
      }) as typeof fetch

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      assert.equal(typeof typedPlugin.auth?.loader, "function")
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      keychainModule.__setCredentials({
        accessToken: "replacement-token",
        refreshToken: "replacement-refresh",
        expiresAt: Date.now() + 8 * 60 * 60_000,
      })

      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
        },
      )

      assert.equal(response.status, 200)
      assert.deepEqual(authorizationHeaders, [
        "Bearer token",
        "Bearer replacement-token",
      ])
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("a 401 with nothing newer at the source attempts a refresh, not surrender", async () => {
    // The overnight shape: a session sits idle -- awaiting a permission prompt,
    // say -- while its access token is rotated or revoked. In the morning the
    // request 401s, and reloading the source returns the same dead token, so
    // there is nothing to retry with. Previously the plugin gave up there and
    // surfaced "OAuth access token has been revoked". A 401 is proof the stored
    // credential is stale, so it must at least try to refresh.
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const { helpersModule, keychainModule } =
        await loadHelpersWithCountingKeychain(Date.now() + 10 * 60_000)
      globalThis.fetch = (async () =>
        new Response('{"name":"revoked"}', { status: 401 })) as typeof fetch

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      const readsAtStart = keychainModule.__getReadCount()
      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
        },
      )

      // The refresh cannot succeed here, so the 401 is still returned -- but the
      // attempt must have happened, which means re-reading the source.
      assert.equal(response.status, 401)
      // Exactly two source reads prove the sequence: the reload that found
      // nothing newer, then the forced refresh. One read means it reloaded and
      // gave up, which is precisely the bug this covers.
      assert.equal(
        keychainModule.__getReadCount() - readsAtStart,
        2,
        "expected reload + forced refresh; one read means it surrendered",
      )
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("auth fetch does not retry a 401 when the source token is unchanged", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    let requestCount = 0
    const errorBody = '{"name":"mcp_UnchangedToken"}'

    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async () => {
        requestCount += 1
        return new Response(errorBody, {
          status: 401,
          headers: { "x-request-id": "unchanged-token-401" },
        })
      }) as typeof fetch

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      assert.equal(typeof typedPlugin.auth?.loader, "function")
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
        },
      )

      assert.equal(response.status, 401)
      assert.equal(response.headers.get("x-request-id"), "unchanged-token-401")
      assert.equal(await response.text(), errorBody)
      assert.equal(requestCount, 1)
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  it("auth fetch preserves the original 401 when credential reload throws", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    let requestCount = 0
    const errorBody = '{"name":"mcp_ReloadFailure"}'

    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
        { throwOnReload: true },
      )
      globalThis.fetch = (async () => {
        requestCount += 1
        return new Response(errorBody, {
          status: 401,
          statusText: "Unauthorized",
          headers: {
            "content-type": "text/plain",
            "x-request-id": "request-401",
          },
        })
      }) as typeof fetch

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      assert.equal(typeof typedPlugin.auth?.loader, "function")
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
        },
      )

      assert.equal(response.status, 401)
      assert.equal(response.statusText, "Unauthorized")
      assert.equal(response.headers.get("content-type"), "text/plain")
      assert.equal(response.headers.get("x-request-id"), "request-401")
      assert.equal(await response.text(), errorBody)
      assert.equal(requestCount, 1)
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })

  // Regression: context_management was added to every string body, so a
  // count_tokens call got it, 400'd, and switched editing off process-wide.
  it("auth fetch records the path a request took on its usage row", async () => {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const home = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = home
    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch
      const plugin = await helpersModule.default({} as never)
      const authConfig = await (
        plugin as { auth: { loader: TestAuthLoader } }
      ).auth.loader(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      const res = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-opus-4-8", messages: [] }),
        },
      )
      await res.text()
      await new Promise<void>((resolve) => setImmediate(resolve))
      const rows = readFileSync(
        join(home, ".local", "share", "opencode", "claude-auth", "usage.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; steps?: string[] })
        .filter((r) => r.kind === "request")
      assert.deepEqual(rows.at(-1)?.steps, ["active", "status:200"])
    } finally {
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("auth fetch adds context editing to Messages calls only", async () => {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const originalEnv = process.env.CLAUDE_AUTH_CONTEXT_EDITING
    process.env.HOME = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-home-"),
    )
    process.env.CLAUDE_AUTH_CONTEXT_EDITING = "1"
    const sent: Record<string, string> = {}
    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async (
        url: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        sent[new URL(String(url)).pathname] = String(init?.body)
        return new Response("{}", { status: 200 })
      }) as typeof fetch
      const plugin = await helpersModule.default({} as never)
      const authConfig = await (
        plugin as { auth: { loader: TestAuthLoader } }
      ).auth.loader(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      const body = JSON.stringify({
        model: "claude-opus-4-8",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "read", input_schema: { type: "object" } }],
      })
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"])
        await authConfig.fetch(`https://api.anthropic.com${path}`, {
          method: "POST",
          body,
        })
      assert.match(sent["/v1/messages"]!, /context_management/)
      assert.doesNotMatch(
        sent["/v1/messages/count_tokens"]!,
        /context_management/,
      )
    } finally {
      globalThis.fetch = originalFetch
      if (originalEnv === undefined)
        delete process.env.CLAUDE_AUTH_CONTEXT_EDITING
      else process.env.CLAUDE_AUTH_CONTEXT_EDITING = originalEnv
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  // Regression: after a prefill trim, the context-editing retry resent the
  // untrimmed body -- the conversation the server had already refused.
  it("auth fetch keeps the prefill trim when it retries without context editing", async () => {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const saved = {
      ce: process.env.CLAUDE_AUTH_CONTEXT_EDITING,
      pf: process.env.CLAUDE_AUTH_RETRY_PREFILL_ERROR,
    }
    process.env.HOME = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-home-"),
    )
    process.env.CLAUDE_AUTH_CONTEXT_EDITING = "1"
    process.env.CLAUDE_AUTH_RETRY_PREFILL_ERROR = "1"
    const bodies: string[] = []
    const err = (message: string) =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message },
        }),
        { status: 400 },
      )
    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(String(init?.body))
        if (bodies.length === 1)
          return err("This model does not support assistant message prefill.")
        if (bodies.length === 2) return err("context_management: not supported")
        return new Response("{}", { status: 200 })
      }) as typeof fetch
      const plugin = await helpersModule.default({} as never)
      const authConfig = await (
        plugin as { auth: { loader: TestAuthLoader } }
      ).auth.loader(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      await authConfig.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({
          model: "claude-opus-4-8",
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "PREFILL" },
          ],
          tools: [{ name: "read", input_schema: { type: "object" } }],
        }),
      })
      assert.equal(bodies.length, 3)
      assert.match(bodies[0]!, /PREFILL/)
      assert.doesNotMatch(bodies[2]!, /PREFILL/)
      assert.doesNotMatch(bodies[2]!, /context_management/)
    } finally {
      globalThis.fetch = originalFetch
      for (const [k, v] of [
        ["CLAUDE_AUTH_CONTEXT_EDITING", saved.ce],
        ["CLAUDE_AUTH_RETRY_PREFILL_ERROR", saved.pf],
      ] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("auth fetch returns quota errors without writing over the terminal UI", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const originalWarn = console.warn
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-home-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    const errorBody = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message:
          "This request would exceed your account's rate limit. Please try again later.",
      },
    })
    let fetchCount = 0
    const warnings: unknown[][] = []

    try {
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async () => {
        fetchCount += 1
        return new Response(errorBody, {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "11218",
          },
        })
      }) as typeof fetch
      console.warn = (...args: unknown[]) => {
        warnings.push(args)
      }

      const plugin = await helpersModule.default({} as never)
      const typedPlugin = plugin as { auth?: { loader?: TestAuthLoader } }
      assert.equal(typeof typedPlugin.auth?.loader, "function")
      const authConfig = await typedPlugin.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          body: JSON.stringify({
            model: "claude-opus-4-8",
            messages: [],
          }),
        },
      )

      assert.equal(response.status, 429)
      // A spent pool: retries paced between a minute and OpenCode's 15-minute
      // cap, never the server's raw 11218s; the message says when one is back.
      const after = Number(response.headers.get("retry-after"))
      assert.ok(after >= 60 && after <= 900, String(after))
      const text = await response.text()
      assert.notEqual(text, errorBody)
      assert.match(text, /Every account is spent/)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(fetchCount, 1)
      assert.deepEqual(warnings, [])
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      console.warn = originalWarn
      if (typeof originalHome === "string") {
        process.env.HOME = originalHome
      } else {
        delete process.env.HOME
      }
    }
  })
})

describe("auth hook — account resolution", () => {
  it("defaults to Account 1 when no input is provided", () => {
    assert.equal(resolveAccount(accounts, undefined).label, "Account 1")
  })

  it("selects Account 2 by its source key", () => {
    assert.equal(
      resolveAccount(accounts, "Claude Code-credentials-b28bbb7c").label,
      "Account 2",
    )
  })

  it("selects Account 3 by its source key", () => {
    assert.equal(
      resolveAccount(accounts, "Claude Code-credentials-abc123").label,
      "Account 3",
    )
  })

  it("falls back to Account 1 when source doesn't match any account", () => {
    assert.equal(
      resolveAccount(accounts, "Claude Code-credentials-unknown").label,
      "Account 1",
    )
  })

  it("returns the correct credentials for the resolved account", () => {
    assert.equal(
      resolveAccount(accounts, "Claude Code-credentials-b28bbb7c").credentials
        .accessToken,
      "at-2",
    )
  })

  it("works correctly when only one account exists", () => {
    const single = [
      {
        label: "Account 1",
        source: "Claude Code-credentials",
        credentials: makeCreds(),
      },
    ]
    assert.equal(resolveAccount(single, undefined).label, "Account 1")
    assert.equal(resolveAccount(single, "nonexistent").label, "Account 1")
  })
})

describe("auth hook — select prompt options", () => {
  it("builds one option per account", () => {
    assert.equal(buildSelectOptions(accounts, accounts[0].source).length, 3)
  })

  it("uses label as display text and source as value", () => {
    const options = buildSelectOptions(accounts, accounts[0].source)
    assert.equal(options[0].label, "Account 1")
    assert.equal(options[0].value, "Claude Code-credentials")
    assert.equal(options[1].label, "Account 2")
    assert.equal(options[1].value, "Claude Code-credentials-b28bbb7c")
  })

  it("marks the active account in its hint", () => {
    const options = buildSelectOptions(
      accounts,
      "Claude Code-credentials-b28bbb7c",
    )
    assert.equal(options[1].hint, "active")
    assert.equal(options[0].hint, undefined)
    assert.equal(options[2].hint, undefined)
  })

  it("shows no prompts when only one account exists", () => {
    const single = [accounts[0]]
    const prompts =
      single.length > 1 ? buildSelectOptions(single, single[0].source) : []
    assert.deepEqual(prompts, [])
  })

  it("shows prompts when multiple accounts exist", () => {
    const prompts =
      accounts.length > 1
        ? buildSelectOptions(accounts, accounts[0].source)
        : []
    assert.equal(prompts.length, 3)
  })
})

describe("auth hook — authorize callback", () => {
  it("returns url as empty string", () => {
    assert.equal(buildAuthorizeResult(accounts[0]).url, "")
  })

  it("returns method: auto", () => {
    assert.equal(buildAuthorizeResult(accounts[0]).method, "auto")
  })

  it("instructions mention the chosen account label", () => {
    assert.ok(
      buildAuthorizeResult(accounts[1]).instructions.includes("Account 2"),
    )
  })

  it("callback returns type: success", async () => {
    assert.equal(
      (await buildAuthorizeResult(accounts[0]).callback()).type,
      "success",
    )
  })

  it("callback returns provider: anthropic", async () => {
    assert.equal(
      (await buildAuthorizeResult(accounts[0]).callback()).provider,
      "anthropic",
    )
  })

  it("callback returns the account's access token", async () => {
    assert.equal(
      (await buildAuthorizeResult(accounts[1]).callback()).access,
      "at-2",
    )
  })

  it("callback returns the account's refresh token", async () => {
    const account = {
      label: "Account 1",
      source: "Claude Code-credentials",
      credentials: makeCreds({ refreshToken: "rt-specific" }),
    }
    assert.equal(
      (await buildAuthorizeResult(account).callback()).refresh,
      "rt-specific",
    )
  })

  it("callback returns the account's expiry timestamp", async () => {
    const account = {
      label: "Account 1",
      source: "Claude Code-credentials",
      credentials: makeCreds({ expiresAt: 1700000000000 }),
    }
    assert.equal(
      (await buildAuthorizeResult(account).callback()).expires,
      1700000000000,
    )
  })
})

describe("syncToPath", () => {
  const tmp = join(tmpdir(), `opencode-test-${process.pid}`)

  it("writes anthropic credentials to auth.json", () => {
    mkdirSync(tmp, { recursive: true })
    const authPath = join(tmp, "auth.json")
    const creds = makeCreds({
      accessToken: "at-write",
      refreshToken: "rt-write",
      expiresAt: 1700000000000,
    })
    syncToPath(authPath, creds, realFs)
    const written = JSON.parse(readFileSync(authPath, "utf-8"))
    assert.deepEqual(written.anthropic, {
      type: "oauth",
      access: "at-write",
      refresh: "rt-write",
      expires: 1700000000000,
    })
    rmSync(tmp, { recursive: true, force: true })
  })

  it("preserves other providers already in auth.json", () => {
    mkdirSync(tmp, { recursive: true })
    const authPath = join(tmp, "auth.json")
    writeFileSync(
      authPath,
      JSON.stringify({
        "github-copilot": { type: "oauth", access: "gh-token" },
      }),
      "utf-8",
    )
    syncToPath(authPath, makeCreds(), realFs)
    const written = JSON.parse(readFileSync(authPath, "utf-8"))
    assert.ok(written["github-copilot"])
    assert.equal(written["github-copilot"].access, "gh-token")
    assert.ok(written.anthropic)
    rmSync(tmp, { recursive: true, force: true })
  })

  it("starts fresh when existing auth.json contains invalid JSON", () => {
    mkdirSync(tmp, { recursive: true })
    const authPath = join(tmp, "auth.json")
    writeFileSync(authPath, "{ broken json {{", "utf-8")
    syncToPath(authPath, makeCreds({ accessToken: "at-fresh" }), realFs)
    const written = JSON.parse(readFileSync(authPath, "utf-8"))
    assert.equal(written.anthropic.access, "at-fresh")
    assert.equal(Object.keys(written).length, 1)
    rmSync(tmp, { recursive: true, force: true })
  })

  it("creates the directory if it does not exist", () => {
    const authPath = join(tmp, "deep", "nested", "auth.json")
    syncToPath(authPath, makeCreds(), realFs)
    assert.ok(JSON.parse(readFileSync(authPath, "utf-8")).anthropic)
    rmSync(tmp, { recursive: true, force: true })
  })
})

function saveAccountSourceTo(stateFile: string, source: string): void {
  const dir = join(stateFile, "..")
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(stateFile, source, "utf-8")
}

function loadPersistedAccountSourceFrom(stateFile: string): string | null {
  try {
    if (existsSync(stateFile)) {
      return readFileSync(stateFile, "utf-8").trim() || null
    }
  } catch {
    // ignore
  }
  return null
}

function resolveStartupAccount(
  candidateAccounts: Account[],
  persistedSource: string | null,
): Account {
  return (
    (persistedSource &&
      candidateAccounts.find((a) => a.source === persistedSource)) ||
    candidateAccounts[0]
  )
}

describe("account persistence — saveAccountSource / loadPersistedAccountSource", () => {
  const tmp = join(tmpdir(), `opencode-persist-test-${process.pid}`)
  const stateFile = join(tmp, "claude-account-source.txt")

  it("returns null when the state file does not exist", () => {
    try {
      rmSync(stateFile, { force: true })
    } catch {
      /* ignore */
    }
    assert.equal(loadPersistedAccountSourceFrom(stateFile), null)
  })

  it("saves and loads the account source correctly", () => {
    saveAccountSourceTo(stateFile, "Claude Code-credentials-b28bbb7c")
    assert.equal(
      loadPersistedAccountSourceFrom(stateFile),
      "Claude Code-credentials-b28bbb7c",
    )
    rmSync(tmp, { recursive: true, force: true })
  })

  it("overwrites a previously saved source", () => {
    saveAccountSourceTo(stateFile, "Claude Code-credentials")
    saveAccountSourceTo(stateFile, "Claude Code-credentials-abc123")
    assert.equal(
      loadPersistedAccountSourceFrom(stateFile),
      "Claude Code-credentials-abc123",
    )
    rmSync(tmp, { recursive: true, force: true })
  })

  it("returns null when the state file is empty", () => {
    mkdirSync(tmp, { recursive: true })
    writeFileSync(stateFile, "   ", "utf-8")
    assert.equal(loadPersistedAccountSourceFrom(stateFile), null)
    rmSync(tmp, { recursive: true, force: true })
  })
})

describe("startup account selection — uses persisted source", () => {
  it("uses Account 1 when no source is persisted", () => {
    assert.equal(resolveStartupAccount(accounts, null).label, "Account 1")
  })

  it("restores Account 2 from persisted source", () => {
    assert.equal(
      resolveStartupAccount(accounts, "Claude Code-credentials-b28bbb7c").label,
      "Account 2",
    )
  })

  it("restores Account 3 from persisted source", () => {
    assert.equal(
      resolveStartupAccount(accounts, "Claude Code-credentials-abc123").label,
      "Account 3",
    )
  })

  it("falls back to Account 1 when the persisted source no longer exists", () => {
    assert.equal(
      resolveStartupAccount(accounts, "Claude Code-credentials-gone").label,
      "Account 1",
    )
  })

  it("restores correct credentials for the persisted account", () => {
    assert.equal(
      resolveStartupAccount(accounts, "Claude Code-credentials-b28bbb7c")
        .credentials.accessToken,
      "at-2",
    )
  })
})

describe("authorize() — immediate syncAuthJson + saveAccountSource", () => {
  const tmp = join(tmpdir(), `opencode-authorize-test-${process.pid}`)

  it("auth.json reflects the chosen account immediately after authorize()", () => {
    mkdirSync(tmp, { recursive: true })
    const authPath = join(tmp, "auth.json")
    const stateFile = join(tmp, "claude-account-source.txt")

    const chosen = accounts[1] // Account 2
    syncToPath(authPath, chosen.credentials, realFs)
    saveAccountSourceTo(stateFile, chosen.source)

    const written = JSON.parse(readFileSync(authPath, "utf-8"))
    assert.equal(written.anthropic.access, "at-2")
    assert.equal(
      loadPersistedAccountSourceFrom(stateFile),
      "Claude Code-credentials-b28bbb7c",
    )

    rmSync(tmp, { recursive: true, force: true })
  })

  it("a subsequent startup restores the account written by authorize()", () => {
    mkdirSync(tmp, { recursive: true })
    const stateFile = join(tmp, "claude-account-source.txt")

    saveAccountSourceTo(stateFile, "Claude Code-credentials-abc123")

    const restored = resolveStartupAccount(
      accounts,
      loadPersistedAccountSourceFrom(stateFile),
    )
    assert.equal(restored.label, "Account 3")
    assert.equal(restored.credentials.accessToken, "at-3")

    rmSync(tmp, { recursive: true, force: true })
  })
})

describe("refreshIfNeeded — token expiry", () => {
  it("returns fresh when token expires more than 60s from now", () => {
    assert.equal(
      refreshIfNeeded(
        makeCreds({ expiresAt: Date.now() + 120_000 }),
        Date.now(),
      ),
      "fresh",
    )
  })

  it("returns expired when token expires in less than 60s", () => {
    assert.equal(
      refreshIfNeeded(
        makeCreds({ expiresAt: Date.now() + 30_000 }),
        Date.now(),
      ),
      "expired",
    )
  })

  it("returns expired when token is already past expiry", () => {
    assert.equal(
      refreshIfNeeded(makeCreds({ expiresAt: Date.now() - 1000 }), Date.now()),
      "expired",
    )
  })

  it("returns expired when token expires exactly at the 60s boundary", () => {
    const now = Date.now()
    assert.equal(
      refreshIfNeeded(makeCreds({ expiresAt: now + 60_000 }), now),
      "expired",
    )
  })

  it("returns fresh when token expires exactly 1ms past the 60s boundary", () => {
    const now = Date.now()
    assert.equal(
      refreshIfNeeded(makeCreds({ expiresAt: now + 60_001 }), now),
      "fresh",
    )
  })
})

describe("quota attribution — the account that served, not the one now active", () => {
  // The balancer rotates the active account on a TIMER (`maybeRotate("sync-tick")`),
  // with no request involved, and a streaming completion outlives several ticks.
  // Attribution used to re-read `getActiveAccount()` once the response was back,
  // so a response was credited to whoever happened to be active by then.
  //
  // Live symptom: three separate subscriptions all reporting the same weekly
  // reset anchor and the same utilisation, which the balancer then read as
  // unanimous exhaustion and refused to rotate past -- while the API went on
  // answering normally.
  // The requested account cannot refresh, so the request goes out on another
  // account's token. The response then describes that other account.
  it("credits borrowed credentials to their owner, never to the failed account", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalPath = process.env.PATH
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-lend-"))
    process.env.HOME = tempHome
    process.env.PATH = tempHome // no `claude` CLI to refresh through
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() + 8 * 60 * 60_000,
        bExpiresAt: Date.now() - 60_000,
        bRefreshResult: "fail",
      })
      const mod = helpersModule as unknown as {
        default: (i: never) => Promise<unknown>
        setActiveAccountSource: (s: string) => void
      }
      globalThis.fetch = (async () =>
        new Response("ok", {
          status: 200,
          headers: {
            "anthropic-ratelimit-unified-5h-utilization": "0.42",
            "anthropic-ratelimit-unified-5h-reset": "1700003600",
            "anthropic-ratelimit-unified-5h-status": "allowed",
            "anthropic-ratelimit-unified-7d-utilization": "0.11",
            "anthropic-ratelimit-unified-7d-reset": "1700500000",
          },
        })) as typeof fetch

      const plugin = await mod.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      mod.setActiveAccountSource("acct-b") // the dead one
      await authConfig.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
      })

      const cache = JSON.parse(
        await readFile(
          join(tempHome, ".local/share/opencode/claude-auth/quota.json"),
          "utf8",
        ),
      ) as Record<string, { fiveHour?: { utilization: number } }>

      assert.equal(
        cache["acct-a"]?.fiveHour?.utilization,
        0.42,
        "the account whose token was used owns the reading",
      )
      assert.equal(
        cache["acct-b"]?.fiveHour,
        undefined,
        "the account that could not refresh served nothing and must hold nothing",
      )
      assert.ok(
        cache["acct-b"]?.loginExpired,
        "the account that could not refresh is shown as login expired",
      )
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      process.env.PATH = originalPath
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("files a 429 on borrowed credentials against their owner, never the failed account", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalPath = process.env.PATH
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-lend-"))
    process.env.HOME = tempHome
    process.env.PATH = tempHome // no `claude` CLI to refresh through
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() + 8 * 60 * 60_000,
        bExpiresAt: Date.now() - 60_000,
        bRefreshResult: "fail",
      })
      const mod = helpersModule as unknown as {
        default: (i: never) => Promise<unknown>
        setActiveAccountSource: (s: string) => void
      }
      globalThis.fetch = (async () =>
        new Response("rate limited", {
          status: 429,
          headers: {
            "anthropic-ratelimit-unified-5h-utilization": "0.42",
            "anthropic-ratelimit-unified-5h-reset": "1700003600",
            "retry-after": "86400",
            "anthropic-ratelimit-unified-5h-status": "rejected",
            "anthropic-ratelimit-unified-7d-utilization": "0.11",
            "anthropic-ratelimit-unified-7d-reset": "1700500000",
          },
        })) as typeof fetch

      const plugin = await mod.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      mod.setActiveAccountSource("acct-b") // the dead one
      await authConfig.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
      })

      const cache = JSON.parse(
        await readFile(
          join(tempHome, ".local/share/opencode/claude-auth/quota.json"),
          "utf8",
        ),
      ) as Record<string, { fiveHour?: { utilization: number } }>

      assert.equal(
        cache["acct-a"]?.fiveHour?.utilization,
        0.42,
        "the account whose token was used owns the reading",
      )
      assert.equal(
        cache["acct-b"]?.fiveHour,
        undefined,
        "the account that could not refresh served nothing and must hold nothing",
      )
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      process.env.PATH = originalPath
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  for (const [name, first] of [
    ["a 401", () => new Response("{}", { status: 401 })],
    [
      "a long-context refusal",
      () =>
        new Response("long context beta is not yet available", { status: 400 }),
    ],
  ] as const)
    it(`retries after ${name} on the request's own account, not a spent active one`, async () => {
      const originalHome = process.env.HOME
      const originalPath = process.env.PATH
      const originalFetch = globalThis.fetch
      const originalSetTimeout = globalThis.setTimeout
      const tempHome = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-retry-"),
      )
      process.env.HOME = tempHome
      process.env.PATH = tempHome // no `claude` CLI to refresh through
      globalThis.setTimeout = (() => ({
        unref() {},
      })) as unknown as typeof setTimeout

      try {
        const now = Math.floor(Date.now() / 1000)
        const config = join(tempHome, ".config/opencode/claude-auth.jsonc")
        const quota = join(
          tempHome,
          ".local/share/opencode/claude-auth/quota.json",
        )
        await mkdir(dirname(config), { recursive: true })
        await mkdir(dirname(quota), { recursive: true })
        await writeFile(config, `{ "useCredits": false }`)
        await writeFile(
          quota,
          JSON.stringify({
            "acct-b": {
              observedAt: now,
              fiveHour: { utilization: 1, resetsAt: now + 3600 },
            },
          }),
        )
        const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
          aExpiresAt: Date.now() + 8 * 60 * 60_000,
          bExpiresAt: Date.now() + 8 * 60 * 60_000,
          bRefreshResult: "success",
          aRefreshes: true,
        })
        const mod = helpersModule as unknown as {
          default: (i: never) => Promise<unknown>
          setActiveAccountSource: (s: string) => void
        }
        const tokens: string[] = []
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          tokens.push(new Headers(init?.headers).get("authorization")!)
          return tokens.length === 1 ? first() : new Response("{}")
        }) as typeof fetch

        const plugin = await mod.default({} as never)
        const typed = plugin as { auth?: { loader?: TestAuthLoader } }
        const authConfig = await typed.auth!.loader!(
          async () => ({
            type: "oauth",
            refresh: "refresh",
            access: "access",
            expires: Date.now() + 60_000,
          }),
          { models: {} },
        )
        mod.setActiveAccountSource("acct-b")
        await authConfig.fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-claude-auth-session": "s" },
          body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
        })

        assert.equal(tokens[0], "Bearer token-a", "bound to the free account")
        assert.equal(tokens.length, 2)
        assert.match(tokens[1]!, /^Bearer token-a/)
      } finally {
        globalThis.setTimeout = originalSetTimeout
        globalThis.fetch = originalFetch
        process.env.PATH = originalPath
        if (typeof originalHome === "string") process.env.HOME = originalHome
        else delete process.env.HOME
      }
    })
  for (const [name, a, b, selection] of [
    ["its own refresh fails", "acct-a", "acct-b", null],
    ["the account is pinned", "acct-a", "acct-b", "acct-a"],
    [
      "a suffixed account cannot refresh",
      "Claude Code-credentials-aabbccdd",
      "Claude Code-credentials",
      null,
    ],
  ] as const)
    it(`never borrows a token after a 401 when ${name}`, async () => {
      const originalHome = process.env.HOME
      const originalPath = process.env.PATH
      const originalFetch = globalThis.fetch
      const originalSetTimeout = globalThis.setTimeout
      const tempHome = await mkdtemp(
        join(tmpdir(), "opencode-claude-auth-own-"),
      )
      process.env.HOME = tempHome
      process.env.PATH = tempHome // no `claude` CLI to refresh through
      globalThis.setTimeout = (() => ({
        unref() {},
      })) as unknown as typeof setTimeout

      try {
        const now = Math.floor(Date.now() / 1000)
        const config = join(tempHome, ".config/opencode/claude-auth.jsonc")
        const data = join(tempHome, ".local/share/opencode/claude-auth")
        await mkdir(dirname(config), { recursive: true })
        await mkdir(data, { recursive: true })
        await writeFile(config, `{ "useCredits": false }`)
        await writeFile(
          join(data, "quota.json"),
          JSON.stringify({
            [b]: {
              observedAt: now,
              fiveHour: { utilization: 1, resetsAt: now + 3600 },
            },
          }),
        )
        if (selection) await writeFile(join(data, "selection.txt"), selection)
        const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
          aExpiresAt: Date.now() + 8 * 60 * 60_000,
          bExpiresAt: Date.now() + 8 * 60 * 60_000,
          bRefreshResult: "success",
          sources: [a, b],
        })
        const mod = helpersModule as unknown as {
          default: (i: never) => Promise<unknown>
        }
        const tokens: string[] = []
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          tokens.push(new Headers(init?.headers).get("authorization")!)
          return new Response("{}", { status: 401 })
        }) as typeof fetch

        const plugin = await mod.default({} as never)
        const typed = plugin as { auth?: { loader?: TestAuthLoader } }
        const authConfig = await typed.auth!.loader!(
          async () => ({
            type: "oauth",
            refresh: "refresh",
            access: "access",
            expires: Date.now() + 60_000,
          }),
          { models: {} },
        )
        const response = await authConfig.fetch(
          "https://api.anthropic.com/v1/messages",
          {
            method: "POST",
            headers: { "x-claude-auth-session": "s" },
            body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
          },
        )

        assert.equal(response.status, 401)
        assert.deepEqual(tokens, ["Bearer token-a"])
      } finally {
        globalThis.setTimeout = originalSetTimeout
        globalThis.fetch = originalFetch
        process.env.PATH = originalPath
        if (typeof originalHome === "string") process.env.HOME = originalHome
        else delete process.env.HOME
      }
    })

  const spent = (now: number) => ({
    observedAt: now,
    fiveHour: { utilization: 1, resetsAt: now + 3 * 3600 },
  })
  for (const [name, config, selection, otherSpent, sent] of [
    ["the only other one is spent", {}, null, true, []],
    ["it was dead at start and the other one is spent", {}, null, true, []],
    ["another one is healthy", {}, null, false, ["Bearer token-b"]],
    ["a dead pin meets a spent other one", {}, "acct-a", true, []],
    ["a dead pin meets a healthy one", {}, "acct-a", false, ["Bearer token-b"]],
    ...[null, "acct-a"].map(
      (pin) =>
        [
          `${pin ? "a dead pin; " : ""}the other one is only lent through the door`,
          {
            preset: "p",
            presets: { p: { accounts: ["acct-a"] } },
            door: { accounts: { "acct-b": { enabled: true } } },
          },
          pin,
          false,
          [],
        ] as const,
    ),
  ] as const)
    for (const session of [undefined, "s"])
      it(`an expired account is replaced only by an allowed one: ${name}${session ? " (bound session)" : ""}`, async () => {
        const originalHome = process.env.HOME
        const originalNow = Date.now
        const originalPath = process.env.PATH
        const originalFetch = globalThis.fetch
        const originalSetTimeout = globalThis.setTimeout
        const tempHome = await mkdtemp(join(tmpdir(), "claude-replace-"))
        process.env.HOME = tempHome
        process.env.PATH = tempHome // no `claude` CLI to refresh through
        globalThis.setTimeout = (() => ({
          unref() {},
        })) as unknown as typeof setTimeout

        try {
          const now = Math.floor(Date.now() / 1000)
          const file = join(tempHome, ".config/opencode/claude-auth.jsonc")
          const data = join(tempHome, ".local/share/opencode/claude-auth")
          await mkdir(dirname(file), { recursive: true })
          await mkdir(data, { recursive: true })
          await writeFile(
            file,
            JSON.stringify({
              useCredits: false,
              quotaProbe: false,
              ...config,
            }),
          )
          await writeFile(
            join(data, "quota.json"),
            JSON.stringify(otherSpent ? { "acct-b": spent(now) } : {}),
          )
          if (selection) await writeFile(join(data, "selection.txt"), selection)
          const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
            // A pin dead from the start, or an account that runs out later.
            aExpiresAt:
              Date.now() +
              (selection || name.includes("dead at start")
                ? -1000
                : 30 * 60_000),
            bExpiresAt: Date.now() + 8 * 60 * 60_000,
            bRefreshResult: "success",
          })
          const mod = helpersModule as unknown as {
            default: (i: never) => Promise<unknown>
          }
          const tokens: string[] = []
          globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
            tokens.push(new Headers(init?.headers).get("authorization")!)
            return new Response("{}", {
              headers: {
                "anthropic-ratelimit-unified-5h-utilization": "0.25",
                "anthropic-ratelimit-unified-5h-reset": String(now + 3600),
              },
            })
          }) as typeof fetch

          const plugin = await mod.default({} as never)
          const typed = plugin as { auth?: { loader?: TestAuthLoader } }
          const authConfig = await typed.auth!.loader!(
            async () => ({
              type: "oauth",
              refresh: "refresh",
              access: "access",
              expires: Date.now() + 60_000,
            }),
            { models: {} },
          )
          tokens.length = 0
          if (!selection) Date.now = () => originalNow() + 60 * 60_000
          const request = authConfig.fetch(
            "https://api.anthropic.com/v1/messages",
            {
              method: "POST",
              headers: session ? { "x-claude-auth-session": session } : {},
              body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
            },
          )
          if (sent.length === 0 && otherSpent) {
            const res = await request
            assert.equal(res.status, 429)
            assert.match(
              await res.text(),
              /Nothing was sent: paid credit is off/,
            )
          } else if (sent.length === 0) {
            await assert.rejects(request, /No allowed Claude account/)
          } else {
            await request
            const quota = JSON.parse(
              await readFile(join(data, "quota.json"), "utf8"),
            )
            assert.equal(quota["acct-b"].fiveHour.utilization, 0.25)
            // acct-a is only marked as expired; the headers are not its own.
            assert.equal(quota["acct-a"]?.fiveHour, undefined)
          }
          assert.deepEqual(tokens, sent)
        } finally {
          Date.now = originalNow
          globalThis.setTimeout = originalSetTimeout
          globalThis.fetch = originalFetch
          process.env.PATH = originalPath
          if (typeof originalHome === "string") process.env.HOME = originalHome
          else delete process.env.HOME
        }
      })

  for (const [name, preset, selection, otherSpent] of [
    ["a valid but ejected pin", false, "acct-b", "ejected"],
    ["a spent pin", false, "acct-b", "spent"],
    ["no pin, a healthy bound account", true, null, null],
  ] as const)
    for (const session of preset ? ["s"] : [undefined, "s"])
      it(`an expired unused default does not stop the request: ${name}${session ? " (bound session)" : ""}`, async () => {
        const originalHome = process.env.HOME
        const originalNow = Date.now
        const originalFetch = globalThis.fetch
        const originalSetTimeout = globalThis.setTimeout
        const tempHome = await mkdtemp(join(tmpdir(), "claude-idle-"))
        process.env.HOME = tempHome
        globalThis.setTimeout = (() => ({
          unref() {},
        })) as unknown as typeof setTimeout

        try {
          const now = Math.floor(Date.now() / 1000)
          const file = join(tempHome, ".config/opencode/claude-auth.jsonc")
          const data = join(tempHome, ".local/share/opencode/claude-auth")
          await mkdir(dirname(file), { recursive: true })
          await mkdir(data, { recursive: true })
          await writeFile(
            file,
            JSON.stringify({
              useCredits: false,
              quotaProbe: false,
              ...(preset
                ? { preset: "p", presets: { p: { accounts: ["acct-b"] } } }
                : {}),
            }),
          )
          const quota = otherSpent === "spent" ? spent(now) : {}
          await writeFile(
            join(data, "quota.json"),
            JSON.stringify({ "acct-b": quota }),
          )
          if (selection) await writeFile(join(data, "selection.txt"), selection)
          const { helpersModule, tempDir } =
            await loadHelpersWithMultiAccountKeychain({
              aExpiresAt: Date.now() + 30 * 60_000,
              bExpiresAt: Date.now() + 8 * 60 * 60_000,
              bRefreshResult: "success",
            })
          // What a 429 with no reset time leaves behind.
          if (otherSpent === "ejected") {
            const balancer = (await import(
              pathToFileURL(join(tempDir, "balance/balancer.ts")).href
            )) as typeof import("./balance/balancer.ts")
            balancer.eject("acct-b", { ejectFor: 60 * 60_000 })
          }
          const mod = helpersModule as unknown as {
            default: (i: never) => Promise<unknown>
          }
          const tokens: string[] = []
          globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
            tokens.push(new Headers(init?.headers).get("authorization")!)
            return new Response("{}")
          }) as typeof fetch

          const plugin = await mod.default({} as never)
          const typed = plugin as { auth?: { loader?: TestAuthLoader } }
          const authConfig = await typed.auth!.loader!(
            async () => ({
              type: "oauth",
              refresh: "refresh",
              access: "access",
              expires: Date.now() + 60_000,
            }),
            { models: {} },
          )
          tokens.length = 0
          Date.now = () => originalNow() + 45 * 60_000
          await authConfig.fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: session ? { "x-claude-auth-session": session } : {},
            body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
          })
          assert.deepEqual(tokens, ["Bearer token-b"])
        } finally {
          Date.now = originalNow
          globalThis.setTimeout = originalSetTimeout
          globalThis.fetch = originalFetch
          if (typeof originalHome === "string") process.env.HOME = originalHome
          else delete process.env.HOME
        }
      })

  it("keeps a rotated retry off credits the session declined", async () => {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const originalSetTimeout = globalThis.setTimeout
    const tempHome = await mkdtemp(join(tmpdir(), "claude-rotated-"))
    process.env.HOME = tempHome
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const now = Math.floor(Date.now() / 1000)
      const file = join(tempHome, ".config/opencode/claude-auth.jsonc")
      const data = join(tempHome, ".local/share/opencode/claude-auth")
      await mkdir(dirname(file), { recursive: true })
      await mkdir(data, { recursive: true })
      await writeFile(
        file,
        JSON.stringify({ quotaProbe: false, autoSwitch: true }),
      )
      await writeFile(
        join(data, "credit-denials.json"),
        JSON.stringify({ s: Date.now() }),
      )
      await writeFile(
        join(data, "quota.json"),
        JSON.stringify({
          "acct-b": {
            observedAt: now,
            fiveHour: { utilization: 1, resetsAt: now + 3600 },
            extra: { enabled: true, capReached: false },
          },
        }),
      )
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() + 8 * 60 * 60_000,
        bExpiresAt: Date.now() + 8 * 60 * 60_000,
        bRefreshResult: "success",
      })
      const mod = helpersModule as unknown as {
        default: (i: never) => Promise<unknown>
      }
      const tokens: string[] = []
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        tokens.push(new Headers(init?.headers).get("authorization")!)
        return new Response("rate limited", {
          status: 429,
          headers: {
            "retry-after": "3600",
            "anthropic-ratelimit-unified-5h-status": "rejected",
            "anthropic-ratelimit-unified-5h-utilization": "1",
            "anthropic-ratelimit-unified-5h-reset": String(now + 3600),
          },
        })
      }) as typeof fetch

      const plugin = await mod.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      tokens.length = 0
      const response = await authConfig.fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          headers: { "x-claude-auth-session": "s" },
          body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
        },
      )
      assert.equal(response.status, 429)
      assert.deepEqual(tokens, ["Bearer token-a"])
    } finally {
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })

  it("does not run the CLI again right after it failed", async () => {
    const originalPath = process.env.PATH
    const originalHome = process.env.HOME
    const bin = await mkdtemp(join(tmpdir(), "opencode-claude-auth-cli-"))
    const calls = join(bin, "calls")
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh\necho "x $1" >> "${calls}"\nexit 1\n`,
      { mode: 0o755 },
    )
    process.env.PATH = bin
    process.env.HOME = bin // not the machine's own config
    try {
      const { tempDir } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() - 1000,
        bExpiresAt: Date.now() - 1000,
        bRefreshResult: "fail",
      })
      const credentials = (await import(
        pathToFileURL(join(tempDir, "credentials.ts")).href
      )) as typeof import("./credentials.ts")
      const account = {
        label: "Account 1",
        source: "acct-a",
        credentials: {
          accessToken: "token-a",
          refreshToken: "",
          expiresAt: Date.now() - 1000,
        },
      }
      credentials.initAccounts([account])
      credentials.refreshIfNeeded(account, 60_000, { session: true })
      credentials.refreshIfNeeded(account, 60_000, { session: true })
      // One call makes two attempts.
      const runs = (await readFile(calls, "utf8")).match(/^x -p/gm)
      assert.equal(runs?.length, 2)
    } finally {
      process.env.PATH = originalPath
      process.env.HOME = originalHome
    }
  })
  it("does not take the primary's token for a suffixed account the CLI left stale", async () => {
    const originalPath = process.env.PATH
    const bin = await mkdtemp(join(tmpdir(), "opencode-claude-auth-cli-"))
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    process.env.PATH = bin
    try {
      const source = "Claude Code-credentials-aabbccdd"
      const { tempDir } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() - 1000,
        bExpiresAt: Date.now() + 8 * 60 * 60_000,
        bRefreshResult: "success",
        sources: [source, "Claude Code-credentials"],
      })
      const credentials = (await import(
        pathToFileURL(join(tempDir, "credentials.ts")).href
      )) as typeof import("./credentials.ts")
      const account = {
        label: "Account 1",
        source,
        configDir: bin,
        credentials: {
          accessToken: "token-a",
          refreshToken: "",
          expiresAt: Date.now() - 1000,
        },
      }
      credentials.initAccounts([account])
      assert.equal(
        credentials.refreshIfNeeded(account, 60_000, { session: true }),
        null,
      )
    } finally {
      process.env.PATH = originalPath
    }
  })
  it("credits the response to the dispatch account after a mid-flight rotation", async () => {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const tempHome = await mkdtemp(join(tmpdir(), "opencode-claude-auth-attr-"))
    process.env.HOME = tempHome
    Date.now = () => 1_700_000_000_000
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout

    try {
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: Date.now() + 8 * 60 * 60_000,
        bExpiresAt: Date.now() + 8 * 60 * 60_000,
        bRefreshResult: "success",
      })
      const mod = helpersModule as unknown as {
        default: (i: never) => Promise<unknown>
        setActiveAccountSource: (s: string) => void
      }

      // The response carries acct-a's real numbers. If attribution is taken
      // after the fact, they land on acct-b.
      globalThis.fetch = (async () => {
        mod.setActiveAccountSource("acct-b") // the sync-tick, mid-flight
        return new Response("ok", {
          status: 200,
          headers: {
            "anthropic-ratelimit-unified-5h-utilization": "0.42",
            "anthropic-ratelimit-unified-5h-reset": "1700003600",
            "anthropic-ratelimit-unified-5h-status": "allowed",
            "anthropic-ratelimit-unified-7d-utilization": "0.11",
            "anthropic-ratelimit-unified-7d-reset": "1700500000",
          },
        })
      }) as typeof fetch

      const plugin = await mod.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )

      mod.setActiveAccountSource("acct-a") // dispatch account
      await authConfig.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [] }),
      })

      const cachePath = join(
        tempHome,
        ".local/share/opencode/claude-auth/quota.json",
      )
      const cache = JSON.parse(await readFile(cachePath, "utf8")) as Record<
        string,
        { fiveHour?: { utilization: number } }
      >

      assert.equal(
        cache["acct-a"]?.fiveHour?.utilization,
        0.42,
        "the account that served must carry its own reading",
      )
      assert.equal(
        cache["acct-b"],
        undefined,
        "the account rotated to mid-flight served nothing and must hold nothing",
      )
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  })
})

describe("hooks for other plugins", () => {
  type Sent = { url: string; body: string; headers: Headers }
  type Registry = {
    before: unknown[]
    response: unknown[]
  }
  const KEY = "__claudeAccountsHooks"
  const BODY = JSON.stringify({
    model: "claude-opus-4-8",
    messages: [{ role: "user", content: "hi" }],
  })
  const MESSAGES = "https://api.anthropic.com/v1/messages"

  async function withPlugin(
    upstream: (n: number, sent: Sent) => Response | Promise<Response>,
    run: (ctx: {
      fetch: (url: string, init?: RequestInit) => Promise<Response>
      sent: Sent[]
      registry: Registry
      plugin: { event: (input: unknown) => Promise<void> }
    }) => Promise<void>,
    seed?: () => Promise<void>,
  ): Promise<void> {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    process.env.HOME = await mkdtemp(
      join(tmpdir(), "opencode-claude-auth-home-"),
    )
    const registry: Registry = { before: [], response: [] }
    ;(globalThis as Record<string, unknown>)[KEY] = registry
    const sent: Sent[] = []
    try {
      await seed?.()
      const { helpersModule } = await loadHelpersWithCountingKeychain(
        Date.now() + 10 * 60_000,
      )
      globalThis.fetch = (async (
        url: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const s = {
          url: String(url),
          body: String(init?.body),
          headers: new Headers(init?.headers),
        }
        sent.push(s)
        return upstream(sent.length, s)
      }) as typeof fetch
      const plugin = await helpersModule.default({} as never)
      const authConfig = await (
        plugin as { auth: { loader: TestAuthLoader } }
      ).auth.loader(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      await run({
        fetch: authConfig.fetch,
        sent,
        registry,
        plugin: plugin as never,
      })
    } finally {
      delete (globalThis as Record<string, unknown>)[KEY]
      globalThis.fetch = originalFetch
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  }

  const ok = () => new Response("{}", { status: 200 })
  const post = (body = BODY): RequestInit => ({ method: "POST", body })
  const as = (agent: string, session: string): RequestInit => ({
    ...post(),
    headers: {
      "x-claude-auth-agent": agent,
      "x-claude-auth-session": session,
    },
  })
  const file = async (path: string, text: string) => {
    const full = join(process.env.HOME!, path)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, text, "utf8")
  }

  it("a changed model row is used by the next request, also for a child", async () => {
    const seed = () =>
      file(
        ".config/opencode/claude-auth.jsonc",
        `{ "configReloadInterval": "1ms", "agentModels": {} }`,
      )
    await withPlugin(
      ok,
      async ({ fetch, sent, plugin }) => {
        const config = ".config/opencode/claude-auth.jsonc"
        let text = `{ "configReloadInterval": "1ms", "agentModels": {} }`
        const set = async (model: string) => {
          const next = modelLiteral(text, "agentModels", "general", model, [
            "general",
          ])
          assert.ok("literal" in next)
          text = setJsoncValue(text, "agentModels", next.literal)!
          await file(config, text)
          await new Promise((r) => setTimeout(r, 20))
        }
        const used = async (session: string) => {
          await (await fetch(MESSAGES, as("general", session))).text()
          return JSON.parse(sent.at(-1)!.body).model
        }
        await plugin.event({
          event: {
            type: "session.created",
            properties: { info: { id: "child", parentID: "parent" } },
          },
        })
        await set("claude-sonnet-5-5")
        assert.equal(await used("child"), "claude-sonnet-5-5")
        await set("claude-haiku-5-5")
        assert.equal(await used("child"), "claude-haiku-5-5")
        recordStep({
          at: new Date().toISOString(),
          session: "parent",
          agent: "general",
          model: "claude-opus-5-5",
          up: true,
          how: "user approved",
          reason: "test",
        })
        assert.equal(await used("child"), "claude-opus-5-5")
        assert.equal(await used("parent"), "claude-haiku-5-5")
      },
      seed,
    )
  })

  it("refuses quick_task paid credit, and lets the main chat through", async () => {
    await withPlugin(ok, async ({ fetch, sent }) => {
      await file(
        ".local/share/opencode/claude-auth/quota.json",
        JSON.stringify({
          "Claude Code-credentials": {
            observedAt: Math.floor(Date.now() / 1000),
            fiveHour: {
              utilization: 1,
              resetsAt: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        }),
      )
      const res = await fetch(MESSAGES, as("quick_task", "s"))
      assert.equal(res.status, 429)
      assert.match(await res.text(), /does not spend paid credit/)
      assert.equal(sent.length, 0)
      await (await fetch(MESSAGES, as("general", "s"))).text()
      assert.equal(sent.length, 1)
    })
  })

  it("refuses a quick_task resend once the allowance is spent", async () => {
    const spent = () =>
      new Response("{}", {
        status: 200,
        headers: {
          "anthropic-ratelimit-unified-5h-utilization": "1",
          "anthropic-ratelimit-unified-5h-reset": String(
            Math.floor(Date.now() / 1000) + 3600,
          ),
          "anthropic-ratelimit-unified-5h-status": "allowed",
        },
      })
    await withPlugin(spent, async ({ fetch, sent, registry }) => {
      let again = ""
      registry.response.push(async (res: Response, ctx: any) => {
        again = await (await ctx.resend(ctx.body)).text()
        return res
      })
      await (await fetch(MESSAGES, as("quick_task", "s"))).text()
      assert.match(again, /does not spend paid credit/)
      assert.equal(sent.length, 1)
    })
  })

  it("a before hook's body and header changes reach fetch", async () => {
    await withPlugin(ok, async ({ fetch, sent, registry }) => {
      const seen: Record<string, unknown> = {}
      registry.before.push((req: Record<string, any>) => {
        Object.assign(seen, {
          url: req.url,
          model: req.model,
          hasAuth: req.headers.has("authorization"),
        })
        req.body.advisor = true
        req.headers.set(
          "anthropic-beta",
          req.headers.get("anthropic-beta") + ",advisor-tool-2026-03-01",
        )
      })
      await (await fetch(MESSAGES, post())).text()
      assert.equal(sent.length, 1)
      assert.equal(JSON.parse(sent[0]!.body).advisor, true)
      assert.match(
        sent[0]!.headers.get("anthropic-beta")!,
        /advisor-tool-2026-03-01$/,
      )
      assert.deepEqual(seen, {
        url: `${MESSAGES}?beta=true`,
        model: "claude-opus-4-8",
        hasAuth: true,
      })
    })
  })

  it("no hooks registered sends the same bytes as a pass-through hook", async () => {
    await withPlugin(ok, async ({ fetch, sent, registry }) => {
      await (await fetch(MESSAGES, post())).text()
      registry.before.push(() => {})
      registry.response.push((res: Response) => res)
      await (await fetch(MESSAGES, post())).text()
      assert.equal(sent[0]!.body, sent[1]!.body)
    })
  })

  it("a response hook can wrap a stream and chunks still arrive one by one", async () => {
    const enc = new TextEncoder()
    let push!: (s: string) => void
    let end!: () => void
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => c.enqueue(enc.encode(s))
        end = () => c.close()
      },
    })
    await withPlugin(
      () =>
        new Response(upstream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      async ({ fetch, registry }) => {
        registry.response.push((res: Response) => {
          const ts = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, c) {
              c.enqueue(
                enc.encode(
                  new TextDecoder().decode(chunk).replace(`"n":"a"`, `"n":"A"`),
                ),
              )
            },
          })
          return new Response(res.body!.pipeThrough(ts), {
            status: res.status,
            headers: res.headers,
          })
        })
        const res = await fetch(MESSAGES, post())
        const reader = res.body!.getReader()
        const dec = new TextDecoder()
        push('event: ping\ndata: {"type":"ping","n":"a"}\n\n')
        const first = await reader.read()
        assert.match(dec.decode(first.value), /"n":"A"/)
        push('event: ping\ndata: {"type":"ping","n":"b"}\n\n')
        const second = await reader.read()
        assert.match(dec.decode(second.value), /"n":"b"/)
        end()
        assert.equal((await reader.read()).done, true)
      },
    )
  })

  it("throwing hooks are skipped and the turn still succeeds", async () => {
    await withPlugin(
      () => new Response('{"ok":1}', { status: 200 }),
      async ({ fetch, sent, registry }) => {
        registry.before.push(
          (req: Record<string, any>) => {
            req.body.half = true
            throw new Error("boom")
          },
          (req: Record<string, any>) => {
            req.body.second = true
          },
        )
        registry.response.push(() => {
          throw new Error("boom")
        })
        const res = await fetch(MESSAGES, post())
        assert.equal(res.status, 200)
        assert.equal(await res.text(), '{"ok":1}')
        const body = JSON.parse(sent[0]!.body)
        assert.equal(body.half, undefined)
        assert.equal(body.second, true)
      },
    )
  })

  it("leaves other endpoints and methods alone", async () => {
    await withPlugin(ok, async ({ fetch, sent, registry }) => {
      let calls = 0
      registry.before.push(() => void calls++)
      registry.response.push((res: Response) => (calls++, res))
      await (await fetch(`${MESSAGES}/count_tokens`, post())).text()
      await (await fetch("https://api.anthropic.com/v1/models")).text()
      assert.equal(calls, 0)
      assert.equal(sent.length, 2)
    })
  })

  it("resend goes out once, on the same account, without the before hooks", async () => {
    await withPlugin(
      (n) =>
        new Response(n === 1 ? '{"first":1}' : '{"second":1}', { status: 200 }),
      async ({ fetch, sent, registry }) => {
        let before = 0
        let again: unknown
        registry.before.push((req: Record<string, any>) => {
          before++
          req.body.advisor = true
        })
        registry.response.push(async (_res: Response, ctx: any) => {
          const body = { ...ctx.body }
          delete body.advisor
          const res = await ctx.resend(body)
          again = await ctx.resend(body).catch((e: Error) => e.message)
          return res
        })
        const res = await fetch(MESSAGES, post())
        assert.equal(await res.text(), '{"second":1}')
        assert.equal(sent.length, 2)
        assert.equal(before, 1)
        assert.equal(JSON.parse(sent[1]!.body).advisor, undefined)
        assert.equal(
          sent[1]!.headers.get("authorization"),
          sent[0]!.headers.get("authorization"),
        )
        assert.match(String(again), /once/)
      },
    )
  })

  it("an internal retry runs the before hooks once per attempt", async () => {
    await withPlugin(
      (n) =>
        n === 1
          ? new Response(
              '{"error":{"message":"Extra usage is required for long context requests"}}',
              { status: 400 },
            )
          : ok(),
      async ({ fetch, sent, registry }) => {
        let before = 0
        let response = 0
        registry.before.push(() => void before++)
        registry.response.push((res: Response) => (response++, res))
        const res = await fetch(MESSAGES, post())
        assert.equal(res.status, 200)
        assert.equal(sent.length, 2)
        assert.equal(before, 2)
        assert.equal(response, 1)
      },
    )
  })

  // Paid credit off is a hard stop, whatever state the accounts are in.
  type Reading =
    | "none"
    | "fine"
    | "over"
    | "spent5"
    | "spent7"
    | "rejected"
    | "reset"
    | "undated"
  const READINGS: Reading[] = ["none", "fine", "over", "spent5", "spent7", "rejected", "reset", "undated"] // prettier-ignore
  const CURRENT_SPENT = new Set<Reading>(["spent5", "spent7", "rejected"])
  const reading = (kind: Reading, now: number) => {
    const five = (utilization: number, resetsAt?: number) => ({
      observedAt: now,
      fiveHour: { utilization, ...(resetsAt ? { resetsAt } : {}) },
    })
    if (kind === "fine") return five(0.2, now + 3600)
    if (kind === "over") return five(0.97, now + 3600)
    if (kind === "spent5") return five(1, now + 3 * 3600)
    // Old, but its week has not turned over.
    if (kind === "spent7")
      return {
        observedAt: now - 20 * 3600,
        sevenDay: { utilization: 1, resetsAt: now + 3 * 86400 },
      }
    if (kind === "rejected")
      return {
        observedAt: now,
        fiveHour: {
          utilization: 0.9,
          resetsAt: now + 3600,
          status: "rejected",
        },
      }
    if (kind === "nearly") return five(0.96)
    if (kind === "reset")
      return { ...five(1, now - 60), observedAt: now - 3600 }
    if (kind === "undated") return { ...five(1), observedAt: now - 3600 }
    return undefined
  }

  type State = {
    a: Reading
    b: Reading
    expired: "no" | "a" | "b" | "both"
    mode: "plain" | "preset" | "door" | "reserved"
    pin: null | "acct-a" | "acct-b"
    deniedBy: "config" | "session" | "nobody"
    shared?: boolean
    /** A third account, only there when set. */
    c?: Reading
    agent?: "quick_task"
    probe?: true
  }

  async function sendIn(
    state: State,
    answer: (account: string, n: number) => Response = () => new Response("{}"),
    blockWrites = false,
  ) {
    const originalHome = process.env.HOME
    const originalFetch = globalThis.fetch
    const originalSetTimeout = globalThis.setTimeout
    const tempHome = await mkdtemp(join(tmpdir(), "claude-nocredit-"))
    process.env.HOME = tempHome
    const originalPath = process.env.PATH
    process.env.PATH = tempHome // only the stand-in `claude` below
    globalThis.setTimeout = (() => ({
      unref() {},
    })) as unknown as typeof setTimeout
    try {
      const now = Math.floor(Date.now() / 1000)
      const file = join(tempHome, ".config/opencode/claude-auth.jsonc")
      const data = join(tempHome, ".local/share/opencode/claude-auth")
      await mkdir(dirname(file), { recursive: true })
      await mkdir(data, { recursive: true })
      await writeFile(
        file,
        JSON.stringify({
          quotaProbe: !!state.probe,
          ...(state.shared ? { bindBy: "none" } : {}),
          ...(state.deniedBy === "config" ? { useCredits: false } : {}),
          ...(state.mode === "preset"
            ? { preset: "p", presets: { p: { accounts: ["acct-b"] } } }
            : {}),
          ...(state.mode === "door"
            ? { door: { accounts: { "acct-b": {} } } }
            : {}),
          ...(state.mode === "reserved"
            ? { accountIds: { "acct-b": { maxUsage: 0.1 } } }
            : {}),
        }),
      )
      if (state.deniedBy === "session")
        await writeFile(
          join(data, "credit-denials.json"),
          JSON.stringify({ s: Date.now() }),
        )
      await writeFile(
        join(data, "quota.json"),
        JSON.stringify({
          "acct-a": reading(state.a, now),
          "acct-b": reading(state.b, now),
          ...(state.c ? { "acct-c": reading(state.c, now) } : {}),
        }),
      )
      // The temp name taken by a directory: every later write of the cache fails.
      if (blockWrites) await mkdir(join(data, `quota.json.tmp-${process.pid}`))
      // A `claude` that only counts its runs: each would be a billable request.
      const cli = join(tempHome, "cli-runs")
      await writeFile(
        join(tempHome, "claude"),
        `#!/bin/sh\n[ "$1" = --version ] || echo x >> "${cli}"\nexit 1\n`,
        { mode: 0o755 },
      )
      if (state.pin) await writeFile(join(data, "selection.txt"), state.pin)
      const dead = Date.now() - 60_000
      const alive = Date.now() + 8 * 60 * 60_000
      const { helpersModule } = await loadHelpersWithMultiAccountKeychain({
        aExpiresAt: ["a", "both"].includes(state.expired) ? dead : alive,
        bExpiresAt: ["b", "both"].includes(state.expired) ? dead : alive,
        bRefreshResult: "fail",
        withC: !!state.c,
      })
      const mod = helpersModule as unknown as {
        default: (i: never) => Promise<unknown>
      }
      const sent: string[] = []
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const token = new Headers(init?.headers).get("authorization")!
        sent.push(token.replace("Bearer token-", "acct-"))
        return answer(sent.at(-1)!, sent.length - 1)
      }) as typeof fetch
      const plugin = await mod.default({} as never)
      const typed = plugin as { auth?: { loader?: TestAuthLoader } }
      const authConfig = await typed.auth!.loader!(
        async () => ({
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        }),
        { models: {} },
      )
      sent.length = 0
      // Only the request's own renewals count, after the retry cooldown.
      await rm(cli, { force: true })
      const realNow = Date.now
      Date.now = () => realNow() + 61_000
      // Retry pauses end at once.
      globalThis.setTimeout = ((fn: () => void) =>
        originalSetTimeout(fn, 0)) as unknown as typeof setTimeout
      let status: number | undefined
      let text = ""
      try {
        const res = await authConfig.fetch(
          "https://api.anthropic.com/v1/messages",
          {
            method: "POST",
            headers: {
              "x-claude-auth-session": "s",
              ...(state.agent ? { "x-claude-auth-agent": state.agent } : {}),
            },
            body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
          },
        )
        status = res.status
        text = await res.text()
      } catch (err) {
        text = String(err)
      }
      const cliRuns = (await readFile(cli, "utf8").catch(() => "")).length / 2
      Date.now = realNow
      const cache = JSON.parse(
        await readFile(join(data, "quota.json"), "utf8"),
      ) as Record<string, { observedAt: number }>
      return { sent, status, text, cliRuns, cache }
    } finally {
      globalThis.fetch = originalFetch
      process.env.PATH = originalPath
      globalThis.setTimeout = originalSetTimeout
      if (typeof originalHome === "string") process.env.HOME = originalHome
      else delete process.env.HOME
    }
  }

  const plain: State = {
    a: "spent5",
    b: "spent7",
    expired: "no",
    mode: "plain",
    pin: null,
    deniedBy: "config",
  }

  it("does not renew another spent account through the CLI after a quick_task uses the last allowance", async () => {
    const got = await sendIn(
      {
        ...quick,
        a: "fine",
        b: "spent7",
        expired: "b",
        deniedBy: "nobody",
        probe: true,
      },
      () =>
        new Response("{}", {
          headers: {
            "anthropic-ratelimit-unified-5h-utilization": "1",
            "anthropic-ratelimit-unified-5h-reset": String(
              Math.floor(Date.now() / 1000) + 3600,
            ),
          },
        }),
    )
    assert.equal(got.cliRuns, 0, JSON.stringify(got))
  })

  it("sends nothing when every allowed account is spent, and says when one is back", async () => {
    const got = await sendIn(plain)
    assert.deepEqual(got.sent, [])
    assert.equal(got.status, 429)
    assert.match(got.text, /Nothing was sent: paid credit is off/)
    assert.match(got.text, /Next back: .+ at \d\d:\d\d/)
  })

  it("serves an account again once its window has reset, or with no reading", async () => {
    for (const a of ["reset", "none", "undated"] as const)
      assert.deepEqual((await sendIn({ ...plain, a })).sent, ["acct-a"], a)
  })

  it("sends a pinned account even when spent", async () => {
    const got = await sendIn({ ...plain, pin: "acct-a" })
    assert.deepEqual(got.sent, ["acct-a"])
  })

  it("does not retry once an answer used the last of the allowance", async () => {
    const got = await sendIn(
      { ...plain, a: "fine" },
      () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                "This model does not support assistant message prefill. context_management",
            },
          }),
          {
            status: 401,
            headers: {
              "anthropic-ratelimit-unified-5h-utilization": "1",
              "anthropic-ratelimit-unified-5h-reset": String(
                Math.floor(Date.now() / 1000) + 3600,
              ),
            },
          },
        ),
    )
    assert.deepEqual(got.sent, ["acct-a"])
  })

  it("never sends an unpinned request on a spent account, for any account state", async () => {
    let seed = 20261228
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647
      return from[seed % from.length]!
    }
    const spentAs = new Set<string>()
    for (let i = 0; i < 80; i++) {
      const state: State = {
        a: pick(READINGS),
        b: pick(READINGS),
        expired: pick(["no", "no", "a", "b"] as const),
        mode: pick(["plain", "preset", "door", "reserved"] as const),
        pin: pick([null, null, "acct-a", "acct-b"] as const),
        deniedBy: pick(["config", "session"] as const),
      }
      const { sent } = await sendIn(state)
      const at = `case ${i}: ${JSON.stringify(state)} sent ${sent.join()}`
      for (const account of sent) {
        const kind = account === "acct-a" ? state.a : state.b
        const pinned = state.pin === account
        assert.ok(pinned || !CURRENT_SPENT.has(kind), at)
        if (pinned) spentAs.add(kind)
      }
      // Nobody stays blocked: two live accounts, no limits on who may serve.
      const free = [state.a, state.b].some((k) => !CURRENT_SPENT.has(k))
      if (
        state.mode === "plain" &&
        !state.pin &&
        state.expired === "no" &&
        free
      )
        assert.equal(sent.length, 1, at)
    }
  })

  type Headed = "none" | "fine" | "spent" | "rejected" | "undated"
  const SHOWS_SPENT = new Set<Headed>(["spent", "rejected", "undated"])
  const reply = (status: number, headed: Headed, retryAfter?: string) => {
    const h = new Headers()
    const five = "anthropic-ratelimit-unified-5h"
    if (headed !== "none") {
      const full = headed === "spent" || headed === "undated"
      h.set(`${five}-utilization`, full ? "1" : "0.9")
      if (headed !== "undated")
        h.set(`${five}-reset`, String(Math.floor(Date.now() / 1000) + 3600))
      if (headed === "rejected") h.set(`${five}-status`, "rejected")
    }
    if (retryAfter) h.set("retry-after", retryAfter)
    return new Response("{}", { status, headers: h })
  }

  it("does not resend a 429 or 529 that shows the account spent", async () => {
    for (const status of [429, 529])
      for (const headed of ["spent", "rejected"] as const)
        for (const retryAfter of [undefined, "1"]) {
          const got = await sendIn({ ...plain, a: "fine" }, () =>
            reply(status, headed, retryAfter),
          )
          const at = `${status} ${headed} ${retryAfter}`
          assert.deepEqual(got.sent, ["acct-a"], at)
          assert.equal(got.status, 429, at)
          assert.match(got.text, /Nothing was sent: paid credit is off/, at)
        }
  })

  it("still retries a 529 on an account with room", async () => {
    const got = await sendIn({ ...plain, a: "fine" }, (_, n) =>
      reply(n ? 200 : 529, "fine"),
    )
    assert.deepEqual(got.sent, ["acct-a", "acct-a"])
    assert.equal(got.status, 200)
  })

  it("never resends unpinned after an answer showed the account spent", async () => {
    let seed = 4242
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647
      return from[seed % from.length]!
    }
    for (let i = 0; i < 60; i++) {
      const state: State = {
        ...plain,
        a: pick(["fine", "none", "over"] as const),
        b: pick(["fine", "none", "spent5"] as const),
        mode: pick(["plain", "plain", "preset", "door", "reserved"] as const),
        pin: pick([null, null, null, "acct-a"] as const),
        deniedBy: pick(["config", "session"] as const),
      }
      const script = Array.from({ length: 12 }, () => ({
        status: pick([429, 529, 429, 529, 401, 200]),
        headed: pick(["none", "fine", "spent", "rejected", "undated"] as const),
        retryAfter: pick([undefined, "1", "3600"]),
      }))
      const spent = new Set<string>()
      const bad: string[] = []
      await sendIn(state, (account, n) => {
        if (spent.has(account) && state.pin !== account)
          bad.push(`send ${n} on ${account}`)
        const step = script[n % script.length]!
        if (SHOWS_SPENT.has(step.headed)) spent.add(account)
        return reply(step.status, step.headed, step.retryAfter)
      })
      assert.deepEqual(
        bad,
        [],
        `case ${i}: ${JSON.stringify({ state, script })}`,
      )
    }
  })

  it("counts a spent reading the cache file would not take", async () => {
    const got = await sendIn(
      { ...plain, a: "fine" },
      () => reply(429, "spent", "1"),
      true,
    )
    assert.deepEqual(got.sent, ["acct-a"])
    assert.match(got.text, /Nothing was sent: paid credit is off/)
  })

  it("names the reset when the only account left is spent", async () => {
    for (const deniedBy of ["config", "session"] as const) {
      const got = await sendIn({ ...plain, a: "fine", expired: "a", deniedBy })
      assert.deepEqual(got.sent, [], deniedBy)
      assert.equal(got.status, 429, deniedBy)
      assert.match(got.text, /Nothing was sent: paid credit is off/, deniedBy)
    }
  })

  it("tries each other account when the first one's login is dead", async () => {
    const state: State = {
      ...plain,
      a: "spent5",
      b: "fine",
      c: "nearly",
      expired: "b",
    }
    assert.deepEqual((await sendIn(state)).sent, ["acct-c"])
  })

  it("does not renew a spent account through the CLI for a session that declined", async () => {
    const state: State = {
      ...plain,
      a: "spent5",
      expired: "both",
      deniedBy: "session",
      // No per-session binding: the request takes the active account.
      shared: true,
    }
    const paid = await sendIn({ ...state, deniedBy: "nobody" })
    assert.equal(paid.cliRuns > 0, true)
    assert.equal((await sendIn(state)).cliRuns, 0)
  })

  it("stamps a reading on arrival, however long a response hook takes", async () => {
    const g = globalThis as unknown as { __claudeAccountsHooks?: unknown }
    const clock = Date.now
    // Ten minutes pass in the hook, which hands back a copy of the response.
    g.__claudeAccountsHooks = {
      before: [],
      response: [
        async (res: Response) => {
          const later = Date.now
          Date.now = () => later() + 600_000
          return new Response(res.body, res)
        },
      ],
    }
    try {
      const { cache } = await sendIn(
        { ...plain, a: "fine", b: "fine" },
        () =>
          new Response("{}", {
            headers: { "anthropic-ratelimit-unified-5h-utilization": "0.3" },
          }),
      )
      const late = cache["acct-a"]!.observedAt - clock() / 1000
      assert.equal(late < 300, true, String(late))
    } finally {
      delete g.__claudeAccountsHooks
      Date.now = clock
    }
  })

  // Paid credit is on for everyone else: quick_task still never uses it.
  const quick: State = {
    ...plain,
    a: "fine",
    deniedBy: "nobody",
    agent: "quick_task",
  }
  const refused = /quick_task .*does not spend paid credit/

  it("does not retry a quick_task on an account a 429 reports spent", async () => {
    const got = await sendIn(quick, () => reply(429, "spent", "1"))
    assert.deepEqual(got.sent, ["acct-a"])
    assert.equal(got.status, 429)
    assert.match(got.text, refused)
  })

  it("moves a quick_task off a spent account, but never off a pin", async () => {
    const free = { ...quick, a: "spent5" as const, b: "fine" as const }
    assert.deepEqual((await sendIn(free)).sent, ["acct-b"])
    const pinned = await sendIn({ ...free, pin: "acct-a" })
    assert.deepEqual(pinned.sent, [])
    assert.match(pinned.text, refused)
  })

  it("does not renew a spent account through the CLI for a quick_task", async () => {
    const state: State = {
      ...quick,
      a: "spent5",
      b: "spent7",
      expired: "both",
      // No per-session binding: the request takes the active account.
      shared: true,
    }
    const paid = await sendIn({ ...state, agent: undefined })
    assert.equal(paid.cliRuns > 0, true)
    const got = await sendIn(state)
    assert.equal(got.cliRuns, 0)
    assert.deepEqual(got.sent, [])
  })

  it("does not renew a session's spent account through the CLI for a quick_task", async () => {
    const state: State = {
      ...quick,
      a: "spent5",
      b: "spent7",
      expired: "both",
    }
    const paid = await sendIn({ ...state, agent: undefined })
    assert.equal(paid.cliRuns > 0, true, JSON.stringify(paid))
    const got = await sendIn(state)
    assert.equal(got.cliRuns, 0, JSON.stringify(got))
    assert.deepEqual(got.sent, [])
  })
})
