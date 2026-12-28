import { getConfig } from "./config.ts"
import { execFileSync, execSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  PRIMARY_SERVICE,
  readAllClaudeAccounts,
  refreshAccount,
  writeBackCredentials,
  type ClaudeAccount,
  type ClaudeCredentials,
} from "./keychain.ts"
import { resetExcludedBetas } from "./betas.ts"
import { type ReplacementView, replacementFor } from "./balance/rotate.ts"
import { emitNotice } from "./notify.ts"
import { acquireRefreshLock } from "./refresh-lock.ts"
import { KeychainTimeoutError, timedOutSources } from "./keychain-timeouts.ts"
import { log } from "./logger.ts"
import { dataFile } from "./paths.ts"
import { TOKEN_SOURCE, tokenFileConfigured } from "./token-file.ts"

export type { ClaudeAccount } from "./keychain.ts"
export type { ClaudeCredentials } from "./keychain.ts"

const CREDENTIAL_CACHE_TTL_MS = 30_000

const accountCacheMap = new Map<
  string,
  { creds: ClaudeCredentials; cachedAt: number }
>()
// Credentials handed to one account but owned by another (see borrow).
// The owner travels with the object so whoever reads a response can credit the
// account whose token was actually used; the requested account never owns them.
const lentOwners = new WeakMap<ClaudeCredentials, string>()
const LEND_COOLDOWN_MS = 5 * 60_000
const RENEW_RETRY_MS = 60_000
const renewFailedAt = new Map<string, number>()
const cliFailedAt = new Map<string, number>()
const heldBackAt = new Map<string, number>()
const lentTo = new Map<string, { source: string; until: number }>()

export function credentialOwner(
  creds: ClaudeCredentials,
  requested: string | null,
): string | null {
  return lentOwners.get(creds) ?? requested
}

function lend(owner: string, creds: ClaudeCredentials): ClaudeCredentials {
  const copy = { ...creds }
  lentOwners.set(copy, owner)
  return copy
}

let activeAccountSource: string | null = null
let allAccounts: ClaudeAccount[] = []

// A Keychain rescan runs `security` synchronously once per account (8 processes for 7
// accounts), blocking the event loop each time; callers on timers and status lines hit it
// dozens of times a minute. Refreshes update the listed account objects in place, so a
// recent list stays current; the list only goes stale when an account is added or removed.
// The scan is shared through globalThis where copies share one; OpenCode 2 isolates each
// per-project copy, so the TTL is what bounds the total there.
const ACCOUNTS_LIST_TTL_MS = 5 * 60_000
const SCAN_KEY = "__claudeAccountsKeychainScan"
type Scan = { at: number; list: ClaudeAccount[] }
const sharedScan = (): Scan =>
  ((globalThis as Record<string, unknown>)[SCAN_KEY] ??= {
    at: 0,
    list: [],
  }) as Scan

export function initAccounts(accounts: ClaudeAccount[]): void {
  allAccounts = accounts
  // The caller just scanned; later copies and reads reuse it.
  const scan = sharedScan()
  scan.list = accounts
  scan.at = Date.now()
}

export function setActiveAccountSource(source: string): void {
  const previous = activeAccountSource
  activeAccountSource = source
  accountCacheMap.delete(source)
  resetExcludedBetas()
  if (previous && previous !== source) {
    // Who switched, not just that a switch happened. Several paths can move the
    // active account — start-up, the balancer, the switcher, a refresh fallback
    // — and a log that names only the accounts cannot tell an intended rotation
    // apart from one path undoing another's work.
    log("account_switch", {
      newSource: source,
      previousSource: previous,
      by: callerFrames(),
    })
  }
}

/**
 * The nearest few frames of our own code, for attributing a switch.
 *
 * Diagnostic only: a stack is captured but never thrown, node paths and the
 * frames belonging to this helper are dropped, and the result is three short
 * names rather than a wall of text.
 */
function callerFrames(): string {
  try {
    const raw = new Error().stack ?? ""
    return raw
      .split("\n")
      .slice(2)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("at ") && !l.includes("node:"))
      .slice(0, 3)
      .map((l) =>
        l
          .replace(/^at\s+/, "")
          .replace(/\s*\(.*\)$/, "")
          .replace(/.*[\\/]/, ""),
      )
      .join(" < ")
  } catch {
    return "unknown"
  }
}

/** `force` rescans now, whatever the cache holds. */
export function refreshAccountsList(force = false): ClaudeAccount[] {
  const scan = sharedScan()
  if (
    !force &&
    scan.list.length > 0 &&
    Date.now() - scan.at < ACCOUNTS_LIST_TTL_MS
  ) {
    allAccounts = scan.list
    return allAccounts
  }
  let fresh: ClaudeAccount[]
  try {
    fresh = readAllClaudeAccounts()
  } catch (err) {
    if (!(err instanceof KeychainTimeoutError) || allAccounts.length === 0) {
      throw err
    }
    fresh = []
  }
  // A slow entry is not a removed one. A slow listing hides any of them.
  for (const known of allAccounts) {
    const slow =
      timedOutSources.has(known.source) || timedOutSources.has("dump-keychain")
    if (slow && !fresh.some((a) => a.source === known.source)) fresh.push(known)
  }
  scan.at = Date.now()
  if (fresh.length === 0 && allAccounts.length > 0) {
    // Transient empty read (e.g. keychain race while the claude CLI rewrites
    // credentials) must not clobber a working session.
    log("accounts_reload_empty", { keptAccounts: allAccounts.length })
    scan.list = allAccounts
    return allAccounts
  }
  scan.list = fresh
  allAccounts = fresh
  return allAccounts
}

/**
 * Rescan now because nothing known can serve: a new login is the way out, and
 * waiting for the list to expire is minutes of refused requests. Many sessions
 * ask at once, so a scan from the last seconds is reused. Never throws.
 */
export function lookForNewLogin(): void {
  if (Date.now() - sharedScan().at < 20_000) return
  try {
    refreshAccountsList(true)
  } catch {
    // Asked again on the next refusal.
  }
}

/**
 * Persisted in place of a source to mean "no pin — let the balancer choose".
 *
 * It lives in the same file as a pinned source rather than in a new one: that
 * file already answers exactly this question, "which account should serve
 * requests", and a sentinel keeps one answer in one place. It cannot collide
 * with a real value — Keychain sources are service names, never `__auto__`.
 */
export const AUTO_SOURCE = "__auto__"

/**
 * Prefix marking the persisted choice as a named preset rather than one account.
 *
 * The same file carries all three answers to "what should serve requests" — a
 * source, `__auto__`, or `preset:<name>` — because they are mutually exclusive
 * answers to one question, and splitting them across files would invite two of
 * them being set at once.
 */
export const PRESET_PREFIX = "preset:"

/**
 * The account list already in memory, without touching the Keychain.
 *
 * `refreshAccountsList()` re-reads the Keychain, which is far too expensive for
 * the per-request path the balancer runs on. The switcher, which opens rarely
 * and must notice an account added since start-up, keeps using that one.
 */
export function listAccounts(): ClaudeAccount[] {
  return allAccounts
}

export function getActiveAccount(): ClaudeAccount | null {
  if (allAccounts.length === 0) return null
  if (activeAccountSource) {
    const found = allAccounts.find((a) => a.source === activeAccountSource)
    if (found) return found
  }
  return allAccounts[0]
}

function getAccountStateFile(): string {
  return dataFile("selection.txt")
}

export function loadPersistedAccountSource(): string | null {
  try {
    const path = getAccountStateFile()
    if (existsSync(path)) {
      return readFileSync(path, "utf-8").trim() || null
    }
  } catch {
    // ignore
  }
  return null
}

export function saveAccountSource(source: string): void {
  try {
    const path = getAccountStateFile()
    const dir = dirname(path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(path, source, "utf-8")
  } catch {
    // Non-fatal
  }
}

function getAuthJsonPaths(): string[] {
  const xdgPath = join(homedir(), ".local", "share", "opencode", "auth.json")
  if (process.platform === "win32") {
    const appData =
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    const localAppDataPath = join(appData, "opencode", "auth.json")
    return [xdgPath, localAppDataPath]
  }
  return [xdgPath]
}

function syncToPath(authPath: string, creds: ClaudeCredentials): void {
  let auth: Record<string, unknown> = {}
  if (existsSync(authPath)) {
    const raw = readFileSync(authPath, "utf-8").trim()
    if (raw) {
      try {
        auth = JSON.parse(raw)
      } catch {
        // Malformed file, start fresh
      }
    }
  }
  const next = {
    type: "oauth",
    access: creds.accessToken,
    refresh: creds.refreshToken,
    expires: creds.expiresAt,
  }

  // Write only when something actually changed. OpenCode owns this file — its
  // Auth.set is the real writer and it reads on demand — so mirroring identical
  // bytes is pure churn against a file it is reading while it builds providers.
  const current = auth.anthropic as Record<string, unknown> | undefined
  if (
    current &&
    current.type === next.type &&
    current.access === next.access &&
    current.refresh === next.refresh &&
    current.expires === next.expires
  ) {
    return
  }

  auth.anthropic = next
  const dir = dirname(authPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  // Write through a temporary file and rename into place. `writeFileSync`
  // truncates first, so for the width of one write the file on disk is empty or
  // half a JSON document -- and this is a file OpenCode reads on its own
  // schedule, including while it builds providers. Nothing is known to have
  // read a torn write: this was found while chasing the `a.name` crash and
  // measured NOT to be its cause (the cause was in ui/display.ts, plus an
  // OpenCode 1.18.30 bug). It is fixed because a reader can lose either way and
  // the atomic version costs nothing, not because it explains a bug.
  //
  // rename(2) is atomic within a filesystem: a concurrent reader sees either
  // the whole old file or the whole new one, never a partial write. The
  // temporary name carries the pid so two OpenCode processes syncing at once
  // cannot clobber each other's staging file.
  const tmpPath = `${authPath}.${process.pid}.tmp`
  try {
    writeFileSync(tmpPath, JSON.stringify(auth, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    })
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600)
    }
    renameSync(tmpPath, authPath)
  } catch (err) {
    // Never leave the staging file behind: it holds a live OAuth token, and the
    // directory is the one OpenCode lists.
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // Best effort -- the original error is the one worth reporting.
    }
    throw err
  }
}

export function syncAuthJson(creds: ClaudeCredentials): void {
  // A mounted token stays in its file.
  if (tokenFileConfigured()) return
  for (const authPath of getAuthJsonPaths()) {
    try {
      syncToPath(authPath, creds)
      log("sync_auth_json", { path: authPath, success: true })
    } catch (err) {
      log("sync_auth_json", {
        path: authPath,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }
}

export const OAUTH_TOKEN_URL = "https://claude.ai/v1/oauth/token"
export const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

export function parseOAuthResponse(
  raw: string,
  currentRefreshToken: string,
  now: number = Date.now(),
): ClaudeCredentials | null {
  let data: {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error?: string
  }
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }

  if (!data.access_token) return null

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? currentRefreshToken,
    expiresAt: Math.trunc(now + (data.expires_in ?? 36_000) * 1000),
  }
}

/**
 * Interpreters that can perform the token POST synchronously.
 *
 * `process.execPath` cannot be assumed to be node: inside OpenCode it is the
 * opencode binary, which does not accept `-e <script>`. Feeding it one produced
 * a failed refresh on every attempt -- 2,873 of them in one log -- after which
 * the plugin silently fell back to a different account.
 *
 * curl is tried first because it is the stable interface here and needs no
 * JavaScript-in-argv quoting; a node-like runtime is the fallback for
 * environments without it. In both cases the refresh token goes in over stdin,
 * never in argv, where it would be visible in the process list.
 */
type PostForm = (url: string, body: string) => string

function looksLikeNodeRuntime(execPath: string): boolean {
  const base = (execPath ?? "").split("/").pop() ?? ""
  return /^(node|bun|deno)(\.exe)?$/i.test(base)
}

/** Ordered transports; the first that exists is used. */
export function resolvePostTransports(
  execPath: string = process.execPath,
  lookup: (bin: string) => string | null = which,
): Array<{ name: string; run: PostForm }> {
  const out: Array<{ name: string; run: PostForm }> = []

  const curl = lookup("curl")
  if (curl) {
    out.push({
      name: "curl",
      run: (url, body) =>
        execFileSync(
          curl,
          [
            "-s",
            "-S",
            "--fail",
            "-X",
            "POST",
            "-H",
            "Content-Type: application/x-www-form-urlencoded",
            "--data-binary",
            "@-",
            url,
          ],
          {
            input: body,
            timeout: 15_000,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          },
        ),
    })
  }

  const runtime = looksLikeNodeRuntime(execPath)
    ? execPath
    : (lookup("node") ?? lookup("bun"))
  if (runtime) {
    const script = `
      let input = '';
      process.stdin.resume();
      process.stdin.on('data', c => input += c);
      process.stdin.on('end', () => {
        fetch(process.env.OAUTH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: input
        })
        .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
        .then(t => process.stdout.write(t))
        .catch(e => { process.stderr.write(String(e)); process.exit(1); });
      });
    `
    out.push({
      name: looksLikeNodeRuntime(execPath) ? "execPath" : "path-runtime",
      run: (url, body) =>
        execFileSync(runtime, ["-e", script], {
          input: body,
          timeout: 15_000,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, OAUTH_URL: url },
        }),
    })
  }

  return out
}

function which(bin: string): string | null {
  try {
    const p = execFileSync("/usr/bin/env", ["sh", "-c", `command -v ${bin}`], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return p || null
  } catch {
    return null
  }
}

export function refreshViaOAuth(
  refreshToken: string,
  url: string = OAUTH_TOKEN_URL,
): ClaudeCredentials | null {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken.trim(),
  }).toString()

  const transports = resolvePostTransports()
  if (transports.length === 0) {
    log("refresh_failed", {
      source: "oauth",
      error: "no usable HTTP transport",
    })
    return null
  }

  for (const transport of transports) {
    try {
      log("refresh_started", { source: "oauth", transport: transport.name })
      const result = transport.run(url, body)
      const creds = parseOAuthResponse(result, refreshToken)
      if (!creds) {
        log("refresh_failed", {
          source: "oauth",
          transport: transport.name,
          error: "no access_token in response",
        })
        continue
      }
      log("refresh_success", {
        source: "oauth",
        transport: transport.name,
        expiresAt: creds.expiresAt,
        validForMinutes: Math.round((creds.expiresAt - Date.now()) / 60_000),
      })
      return creds
    } catch (err) {
      log("refresh_failed", {
        source: "oauth",
        transport: transport.name,
        error: err instanceof Error ? err.message.slice(0, 200) : String(err),
      })
    }
  }

  return null
}

// The CLI names its Keychain entry after CLAUDE_CONFIG_DIR exactly as set, and
// after nothing when it is unset: `primary` must run without it.
function refreshViaCli(
  configDir?: string,
  requireConfigDir = false,
  primary = false,
): boolean {
  if (requireConfigDir && !configDir) {
    log("refresh_cli_skipped", {
      source: "cli",
      reason: "configDir unknown for suffixed account",
    })
    return false
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: "dumb",
    ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
  }
  delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  if (primary) delete env.CLAUDE_CONFIG_DIR

  const maxAttempts = 2
  for (let i = 0; i < maxAttempts; i++) {
    log("refresh_started", { source: "cli", attempt: i + 1, configDir })
    try {
      execSync("claude -p . --model haiku", {
        timeout: 60_000,
        encoding: "utf-8",
        env,
        stdio: "ignore",
        cwd: tmpdir(),
      })
      log("refresh_success", { source: "cli" })
      return true
    } catch (err) {
      log("refresh_failed", {
        source: "cli",
        attempt: i + 1,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  log("refresh_cli_exhausted", { source: "cli", configDir })
  return false
}

/**
 * Refreshes the given (or active) account's credentials if they are within
 * `thresholdMs` of expiry. Defaults to 60s, matching the reactive
 * per-request refresh path. Callers that want a proactive refresh further
 * ahead of expiry (e.g. a background timer) should pass a larger threshold —
 * the account resolution (via getActiveAccount()) stays correct regardless
 * of threshold, so this always operates on the currently active account
 * unless one is explicitly passed in.
 */
/**
 * Wait briefly for whichever process holds the lock to publish a token.
 *
 * Polls the credential source rather than the lock: what matters is a usable
 * token appearing, not the lock being released. Gives up quickly -- a caller
 * that waits too long is worse than one that tries its own refresh.
 */
function waitForForeignRefresh(
  target: ClaudeAccount,
  usable: (c: ClaudeCredentials) => boolean,
  budgetMs = 5000,
  stepMs = 250,
): ClaudeCredentials | null {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    try {
      const fresh = refreshAccount(target.source, target.configDir)
      if (fresh && usable(fresh)) {
        target.credentials = fresh
        log("refresh_adopted_foreign", {
          source: target.source,
          expiresAt: fresh.expiresAt,
        })
        return fresh
      }
    } catch {
      // keep waiting
    }
    // Synchronous sleep: this whole path is sync by contract.
    const until = Date.now() + stepMs
    while (Date.now() < until) {
      /* spin */
    }
  }
  log("refresh_wait_timeout", { source: target.source, budgetMs })
  return null
}

/**
 * Renew one account's own login, at most once across every process on this
 * machine.
 *
 * Renewing rotates the refresh token, so the whole of "read the stored login,
 * renew it, store the new one" happens under the per-account lock. Letting the
 * lock go before the store would let the next process read, and spend, the
 * refresh token that was just used up.
 *
 * `thresholdMs` of Infinity means the server refused the token in hand: any
 * other token still valid at the source is then newer and is taken as it is.
 *
 * Returns "busy" when another process still holds the lock after the wait, and
 * null when the renewal was refused. Never uses the CLI or another account.
 */
export function renewAccount(
  target: ClaudeAccount,
  thresholdMs = 60_000,
  refresh: (refreshToken: string) => ClaudeCredentials | null = refreshViaOAuth,
): ClaudeCredentials | "busy" | null {
  // Never renewed.
  if (target.source === TOKEN_SOURCE) {
    return target.credentials.accessToken ? target.credentials : null
  }

  const held = target.credentials
  const fresh = (c: ClaudeCredentials): boolean =>
    Number.isFinite(thresholdMs)
      ? c.expiresAt > Date.now() + thresholdMs
      : c.expiresAt > Date.now() + 60_000 && c.accessToken !== held.accessToken

  let release = acquireRefreshLock(target.source)
  if (!release) {
    log("refresh_deferred", {
      source: target.source,
      reason: "another process is refreshing this account",
    })
    const fromOther = waitForForeignRefresh(target, fresh)
    if (fromOther) return fromOther
    release = acquireRefreshLock(target.source)
    if (!release) return "busy"
  }

  try {
    let refreshToken = held.refreshToken
    try {
      const stored = refreshAccount(target.source, target.configDir)
      if (stored && fresh(stored)) {
        target.credentials = stored
        log("refresh_not_needed", {
          source: target.source,
          reason: "source already holds a fresh token",
          expiresAt: stored.expiresAt,
        })
        return stored
      }
      if (stored?.refreshToken && stored.refreshToken !== refreshToken) {
        log("refresh_token_rotated_elsewhere", { source: target.source })
        refreshToken = stored.refreshToken
      }
    } catch {
      // The source cannot be read now; the login in memory is what there is.
    }
    if (!refreshToken) return null

    const renewed = refresh(refreshToken)
    if (!renewed || renewed.expiresAt <= Date.now() + 60_000) return null
    target.credentials = renewed
    // The stored refresh token is used up, so one failed write is not the end.
    const stored = [1, 2, 3].some(() =>
      writeBackCredentials(target.source, renewed, target.configDir),
    )
    if (!stored) {
      // This process goes on from memory; others still see the used-up login.
      log("renew_store_failed", { source: target.source })
    }
    return renewed
  } finally {
    release()
  }
}

export function refreshIfNeeded(
  account: ClaudeAccount | undefined,
  thresholdMs: number,
  // What a replacement or a renewal may spend; null renews this account only.
  view: ReplacementView | null,
): ClaudeCredentials | null {
  const target = account ?? getActiveAccount()
  if (!target) return null

  // Pick up external updates to .credentials.json (e.g. switch_claude_account
  // on Windows). Bounded by getCachedCredentials's 30s TTL: fires at most
  // ~2x/min under load. macOS keychain sources stay on the in-memory path;
  // their state is mutated only by our own writeBackCredentials, so no
  // external-update vector exists for them.
  if (target.source === "file" || target.source === TOKEN_SOURCE) {
    const onDisk = refreshAccount(target.source)
    if (onDisk) target.credentials = onDisk
  }

  const creds = target.credentials
  // Nothing renews or replaces a mounted token.
  if (target.source === TOKEN_SOURCE) return creds.accessToken ? creds : null
  if (creds.expiresAt > Date.now() + thresholdMs) return creds

  // Another account only stands in for a token that has run out, and is chosen
  // again every time: it may have been spent since the last request.
  const replace = (): ClaudeCredentials | null =>
    view && target.credentials.expiresAt <= Date.now() + 60_000
      ? borrow(target.source, view)
      : null

  // While the account's own refresh keeps failing, a dead account is not
  // retried (a blocking CLI call) on every cache miss.
  if ((lentTo.get(target.source)?.until ?? 0) > Date.now()) {
    const standIn = replace()
    if (standIn) return standIn
  }

  // A CLI renewal sends a model request, so only a session that may spend paid
  // credit starts one. Anyone else does not ask again at once.
  const mayRunCli =
    !!view?.session &&
    !view.neverPaid &&
    view.useCredits !== false &&
    getConfig().useCredits !== false
  if (
    !mayRunCli &&
    Date.now() - (heldBackAt.get(target.source) ?? 0) < RENEW_RETRY_MS
  )
    return replace()

  const previousExpiry = creds.expiresAt

  log("refresh_needed", {
    source: target.source,
    expiresAt: creds.expiresAt,
    expiresIn: creds.expiresAt - Date.now(),
  })

  if (creds.refreshToken) {
    const renewed = renewAccount(target, thresholdMs)
    if (renewed === "busy") {
      // A second renewal, ours or the CLI's, would log the holder out.
      log("refresh_skipped", {
        source: target.source,
        reason: "another process is still refreshing this account",
      })
      return replace()
    }
    if (renewed) {
      emitNotice({
        kind: "refresh-succeeded",
        source: target.source,
        extendedByMinutes: Math.max(
          0,
          Math.round((renewed.expiresAt - previousExpiry) / 60_000),
        ),
        via: "oauth",
      })
      return renewed
    }
  }
  log("refresh_fallback_cli", { source: target.source })
  const isSuffixedAccount =
    target.source !== PRIMARY_SERVICE &&
    target.source.startsWith(PRIMARY_SERVICE + "-")
  // A failed CLI run blocks for up to 2x60 s, so it is not repeated at once.
  const failedRecently =
    Date.now() - (cliFailedAt.get(target.source) ?? 0) < RENEW_RETRY_MS
  if (!mayRunCli)
    log("refresh_cli_skipped", {
      source: target.source,
      reason: "the renewal is billable and the caller may not spend",
    })
  const runCli = !failedRecently && mayRunCli
  const cliSucceeded =
    runCli &&
    refreshViaCli(
      target.configDir,
      isSuffixedAccount,
      target.source === PRIMARY_SERVICE,
    )
  const refreshed = cliSucceeded
    ? refreshAccount(target.source, target.configDir)
    : undefined
  if (refreshed && refreshed.expiresAt > Date.now() + 60_000) {
    target.credentials = refreshed
    return refreshed
  }
  if (runCli) cliFailedAt.set(target.source, Date.now())
  if (!mayRunCli) heldBackAt.set(target.source, Date.now())

  const fallback = replace()
  if (fallback) {
    lentTo.set(target.source, {
      source: credentialOwner(fallback, target.source)!,
      until: Date.now() + LEND_COOLDOWN_MS,
    })
    return fallback
  }

  emitNotice({
    kind: "refresh-failed",
    source: target.source,
    reason: mayRunCli
      ? "every refresh path failed"
      : "renewal failed, and the billable Claude CLI is only run for a session that may spend paid credit",
  })
  log("refresh_exhausted", {
    source: target.source,
    hadCredentials: !!refreshed,
    expiresAt: refreshed?.expiresAt,
  })
  return null
}

// The balancer's normal choice stands in for an account that cannot serve.
// Its token is read from the source if need be, never renewed from here.
function borrow(
  failed: string,
  view: ReplacementView,
): ClaudeCredentials | null {
  const usable = (c: ClaudeCredentials) => c.expiresAt > Date.now() + 60_000
  const previous = lentTo.get(failed)?.source
  const unusable = new Set([failed])
  for (;;) {
    const source = replacementFor(unusable, view, previous)
    const account = allAccounts.find((a) => a.source === source)
    if (!account || unusable.has(account.source)) return null
    if (!usable(account.credentials)) {
      try {
        const fresh = refreshAccount(account.source, account.configDir)
        if (fresh && usable(fresh)) account.credentials = fresh
      } catch {
        // Unreadable now: the next choice may do.
      }
    }
    if (!usable(account.credentials)) {
      unusable.add(account.source)
      continue
    }
    if (account.source !== previous) {
      log("refresh_fallback_account", {
        failedSource: failed,
        usedSource: account.source,
      })
      emitNotice({
        kind: "account-switched",
        failedSource: failed,
        usedSource: account.source,
      })
    }
    return lend(account.source, account.credentials)
  }
}

export function getCredentialsForSync(): ClaudeCredentials | null {
  const account = getActiveAccount()
  if (!account) return null

  const creds = account.credentials
  if (creds.expiresAt > Date.now() + 60_000) {
    return creds
  }

  return null
}

/**
 * Re-read only the active account's credentials from its source (single
 * keychain service read or credentials file) and update them in place.
 * Used on 401 so an externally refreshed token is picked up without a
 * full multi-account keychain rescan.
 */
export function reloadActiveAccount(): void {
  const account = getActiveAccount()
  if (!account) return
  try {
    const fresh = refreshAccount(account.source)
    if (fresh) account.credentials = fresh
  } catch (err) {
    log("account_reload_failed", {
      source: account.source,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Refresh the active account's credentials via OAuth even though they
 * still look valid locally. Used on 401 when the source still holds the
 * rejected token (revoked, the claude CLI hasn't refreshed it yet).
 * Renews the given account or nothing: borrowing another one's token would skip
 * the balancer's credit and pin checks. A failure is not retried for a minute.
 * On success the account, its source, and the cache are all updated.
 * The refresh function is injectable for tests.
 */
export function forceRefreshActiveAccount(
  refresh: (refreshToken: string) => ClaudeCredentials | null = refreshViaOAuth,
  account: ClaudeAccount | null = getActiveAccount(),
): ClaudeCredentials | null {
  if (!account?.credentials.refreshToken) return null
  const failedAt = renewFailedAt.get(account.source) ?? 0
  if (Date.now() - failedAt < RENEW_RETRY_MS) return null

  const renewed = renewAccount(account, Number.POSITIVE_INFINITY, refresh)
  if (renewed && renewed !== "busy") {
    accountCacheMap.set(account.source, {
      creds: renewed,
      cachedAt: Date.now(),
    })
    return renewed
  }

  // Busy means another process is renewing it: the next reload picks it up.
  if (renewed === null) renewFailedAt.set(account.source, Date.now())
  log("force_refresh_failed", { source: account.source })
  return null
}
/**
 * Drop the active account's cached credentials so the next
 * getCachedCredentials() call re-reads from the source, bypassing the
 * 30s TTL. Used when the API rejects a token (401) that still looks
 * valid locally.
 */
export function invalidateCredentialCache(): void {
  const account = getActiveAccount()
  if (account) {
    accountCacheMap.delete(account.source)
    log("cache_invalidated", { source: account.source })
  }
}

export function getCachedCredentials(
  view: ReplacementView,
): ClaudeCredentials | null {
  const account = getActiveAccount()
  if (!account) return null

  const now = Date.now()
  const cached = accountCacheMap.get(account.source)
  if (
    cached &&
    now - cached.cachedAt < CREDENTIAL_CACHE_TTL_MS &&
    cached.creds.expiresAt > now + 60_000
  ) {
    log("cache_hit", {
      source: account.source,
      ttlRemaining: CREDENTIAL_CACHE_TTL_MS - (now - cached.cachedAt),
    })
    return cached.creds
  }

  log("cache_miss", {
    source: account.source,
    reason: cached ? "stale or expiring" : "empty",
  })

  const fresh = refreshIfNeeded(account, 60_000, view)
  if (!fresh) {
    log("credentials_unavailable", { source: account.source })
    accountCacheMap.delete(account.source)
    return null
  }

  // A borrowed token is not kept: whether it is still allowed is asked again.
  if (lentOwners.has(fresh)) accountCacheMap.delete(account.source)
  else accountCacheMap.set(account.source, { creds: fresh, cachedAt: now })
  return fresh
}

export function reloadCredentialsFromSource(
  account: ClaudeAccount | null = getActiveAccount(),
): ClaudeCredentials | null {
  if (!account) return null

  let reloaded: ClaudeCredentials | null
  try {
    reloaded = refreshAccount(account.source)
  } catch {
    accountCacheMap.delete(account.source)
    log("credentials_source_reload", {
      source: account.source,
      success: false,
      reason: "read_error",
    })
    return null
  }
  // A removed or spoiled token file takes the old token with it.
  if (account.source === TOKEN_SOURCE && reloaded) {
    account.credentials = reloaded
  }
  const now = Date.now()
  if (
    !reloaded ||
    !reloaded.accessToken.trim() ||
    reloaded.expiresAt <= now + 60_000
  ) {
    accountCacheMap.delete(account.source)
    log("credentials_source_reload", {
      source: account.source,
      success: false,
      reason: !reloaded
        ? "unavailable"
        : !reloaded.accessToken.trim()
          ? "invalid"
          : "expiring",
    })
    return null
  }

  account.credentials = reloaded
  accountCacheMap.set(account.source, { creds: reloaded, cachedAt: now })
  log("credentials_source_reload", {
    source: account.source,
    success: true,
  })
  return reloaded
}
