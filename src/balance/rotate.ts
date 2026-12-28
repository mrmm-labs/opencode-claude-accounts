/**
 * The side-effecting half of the balancer.
 *
 * `balancer.ts` decides; this applies. Keeping them apart is what lets the
 * whole policy be tested without a Keychain or a network, and it keeps the one
 * rule that makes the feature hot-reloadable honest: the config is read *here*,
 * at each decision, never captured at start-up. Edit `claude-auth.jsonc` and
 * the next request already obeys it.
 *
 * Applying a rotation is cheap because the provider is not re-registered. The
 * custom `fetch` in `index.ts` resolves the token per request via
 * `getCachedCredentials()`, so changing the active account changes who serves
 * the very next call — no provider reload, no OpenCode restart.
 */

import {
  AUTO_SOURCE,
  PRESET_PREFIX,
  getActiveAccount,
  listAccounts,
  loadPersistedAccountSource,
  refreshAccountsList,
  setActiveAccountSource,
} from "../credentials.ts"
import { type ClaudeAuthConfig, getConfig } from "../config.ts"
import { emitNotice } from "../notify.ts"
import { log } from "../logger.ts"
import {
  type CredentialState,
  type Decision,
  assess,
  clearEjection,
  eject,
  recoveryTimes,
  resolvePools,
  selectAccount,
  spentRetry,
} from "./balancer.ts"
import { accountKey } from "./account-key.ts"
import type { ClaudeAccount } from "../keychain.ts"
import {
  type HeaderLike,
  bindingWindow,
  includedLeft,
  includedSpent,
  parseQuotaHeaders,
  quotaEntry,
  readQuotaCache,
  writeQuotaForAccount,
} from "./quota.ts"
import { currentUsageIndex, recordRotation } from "./usage.ts"

/**
 * Which account a fresh process should start on.
 *
 * Never one that cannot serve a request. The Keychain's first entry is not
 * necessarily usable — here it is an entry holding no access token — and
 * starting there put the plugin on a dead account until the first rotation,
 * once per init, with the label advertising it the whole time.
 *
 * A pin is honoured only if it can actually serve; a pin to a dead account is a
 * stale instruction, not a reason to fail every request.
 */
export function pickStartupAccount<T extends { source: string }>(
  accounts: readonly T[],
  persisted: string | null,
  isUsable: (a: T) => boolean,
): T | undefined {
  if (accounts.length === 0) return undefined
  const pin = pinOf(persisted)
  const pinned = pin ? accounts.find((a) => a.source === pin) : undefined
  if (pinned && isUsable(pinned)) return pinned
  return accounts.find((a) => isUsable(a)) ?? accounts[0]
}

/** The account a stored selection pins, or null for auto, a preset or nothing. */
export function pinOf(persisted: string | null): string | null {
  return persisted &&
    persisted !== AUTO_SOURCE &&
    !persisted.startsWith(PRESET_PREFIX)
    ? persisted
    : null
}

export type ReplacementView = {
  useCredits?: false
  allowReserve?: boolean
  /** A side job: no paid credit, whatever the config or a pin says. */
  neverPaid?: true
  /** These are the limits of a session's own request. */
  session?: true
}

/**
 * The account the balancer lets stand in for the unusable ones, or null. A pin
 * to one of them is dead, so the config decides; a spent account is never it.
 */
export function replacementFor(
  unusable: ReadonlySet<string>,
  view: ReplacementView,
  previous?: string,
): string | null {
  const accounts = listAccounts()
  const stored = loadPersistedAccountSource()
  const pin = pinOf(stored)
  const { cfg } = resolveActiveConfig(
    getConfig(),
    pin && unusable.has(pin) ? null : liveSelection(stored, accounts),
  )
  const decision = selectAccount(
    accounts.map((a) => ({
      source: a.source,
      label: a.label,
      credential: unusable.has(a.source)
        ? ("unusable" as const)
        : credentialState(a),
    })),
    readQuotaCache(),
    view.useCredits === false ? { ...cfg, useCredits: false } : cfg,
    previous ?? null,
    Date.now(),
    { usage: currentUsageIndex(), allowReserve: view.allowReserve },
  )
  return !decision || decision.pool === "exhausted" ? null : decision.source
}

/**
 * False when `serving` is in use while one of `origins` (or the pin) has run out
 * and the balancer would not choose it to stand in. Start-up and re-binding
 * move off a dead account without asking about spend; this asks.
 */
export function standInAllowed(
  serving: string,
  origins: readonly (string | null)[],
  view: ReplacementView,
  nowMs: number = Date.now(),
): boolean {
  const accounts = listAccounts()
  const stored = loadPersistedAccountSource()
  // A live pin means exactly that account, spent or not.
  if (serving === pinOf(liveSelection(stored, accounts, nowMs))) return true
  const pin = pinOf(stored)
  const ranOut = [pin, ...origins].some((source) => {
    if (!source || source === serving) return false
    const creds = accounts.find((a) => a.source === source)?.credentials
    // An entry that never held a token was never in use.
    if (!creds) return source === pin
    return !!creds.accessToken && creds.expiresAt <= nowMs
  })
  return !ranOut || balancerAllows(serving, view)
}

/**
 * With paid credit off, a request may go out on a spent account only when that
 * account is pinned. The one rule for every send.
 */
export function wouldCharge(
  source: string | null,
  view: ReplacementView,
): boolean {
  if (!source) return false
  if (!view.neverPaid) {
    if (view.useCredits !== false && getConfig().useCredits !== false)
      return false
    const stored = loadPersistedAccountSource()
    if (source === pinOf(liveSelection(stored, listAccounts()))) return false
  }
  return includedSpent(quotaEntry(readQuotaCache(), source))
}

/**
 * A CLI renewal sends a model request. Unless included quota is known to be
 * left, only a session that may spend paid credit starts one.
 */
export function renewalMayCharge(
  source: string,
  view: ReplacementView | null,
): boolean {
  if (includedLeft(quotaEntry(readQuotaCache(), source))) return false
  if (!view?.session || view.neverPaid) return true
  if (view.useCredits !== false && getConfig().useCredits !== false)
    return false
  const stored = loadPersistedAccountSource()
  return source !== pinOf(liveSelection(stored, listAccounts()))
}

/** The accounts whose reading says they have nothing included left. */
export function spentSources(): Set<string> {
  const cache = readQuotaCache()
  return new Set(
    listAccounts()
      .map((a) => a.source)
      .filter((s) => includedSpent(quotaEntry(cache, s))),
  )
}

/**
 * Paid credit is off and a selected account is only waiting for its reset: the
 * answer is when it is back, not that a login failed.
 */
export function waitingForReset(view: ReplacementView): boolean {
  if (view.useCredits !== false && getConfig().useCredits !== false)
    return false
  const spent = spentSources()
  return selectedMembers().members.some(
    (m) => m.credential !== "unusable" && spent.has(m.source),
  )
}

/** Whether the balancer would choose `source` if it were the only one left. */
export function balancerAllows(source: string, view: ReplacementView): boolean {
  const others = listAccounts()
    .map((a) => a.source)
    .filter((s) => s !== source)
  return replacementFor(new Set(others), view) === source
}

/**
 * The stored selection, or null when it pins an account that is gone or cannot
 * authenticate: a dead pin is a stale instruction, so the config decides.
 */
export function liveSelection(
  persisted: string | null,
  accounts: readonly ClaudeAccount[],
  nowMs: number = Date.now(),
): string | null {
  const pin = pinOf(persisted)
  if (!pin) return persisted
  const account = accounts.find((a) => a.source === pin)
  return account && credentialState(account, nowMs) !== "unusable"
    ? persisted
    : null
}

/**
 * Fold the selected preset into the config.
 *
 * Precedence is deliberate: what you chose in the switcher beats `preset` in the
 * file, which beats the bare top-level settings. A preset named but not defined
 * is ignored rather than fatal — a typo should not silently narrow which
 * accounts may serve requests.
 */
export function resolveActiveConfig(
  cfg: ClaudeAuthConfig,
  persisted: string | null,
): { cfg: ClaudeAuthConfig; preset: string | null } {
  const pin = pinOf(persisted)
  // A pin is a selection of one. Folding the file's preset in under it is what
  // made a pin outside that preset have no effect.
  if (pin && cfg.pinBlocksRotation)
    return { cfg: { ...cfg, accounts: [pin], pools: [] }, preset: null }
  if (pin) cfg = { ...cfg, pinFirst: pin }

  const chosen = persisted?.startsWith(PRESET_PREFIX)
    ? persisted.slice(PRESET_PREFIX.length)
    : cfg.preset || null
  if (!chosen) return { cfg, preset: null }

  const preset = cfg.presets[chosen]
  if (!preset) {
    log("preset_unknown", {
      requested: chosen,
      known: Object.keys(cfg.presets),
    })
    return { cfg, preset: null }
  }

  // Fold the preset's per-account ceilings onto the registry: each id the
  // preset names replaces that account's own maxUsage while the preset is
  // selected, every other account inherits its own. Keyed by id, which is what
  // migration rewrites every reference to.
  const accountIds = preset.maxUsage
    ? Object.fromEntries(
        Object.entries(cfg.accountIds).map(([id, entry]) => {
          const override = preset.maxUsage?.[id]
          return [id, override ? { ...entry, maxUsage: override } : entry]
        }),
      )
    : cfg.accountIds

  return {
    cfg: {
      ...cfg,
      accountIds,
      overflow: {
        enabled: cfg.accounts,
        placed: Object.values(cfg.presets).flatMap((p) => [
          ...(p.accounts ?? []),
          ...(p.pools ?? []).flatMap((t) => t.accounts),
        ]),
        lent: Object.keys(
          (cfg.door as { accounts?: object } | undefined)?.accounts ?? {},
        ),
      },
      ...(preset.capMode ? { capMode: preset.capMode } : {}),
      ...(preset.strategy ? { strategy: preset.strategy } : {}),
      // Behaviour overrides: named on the preset, inherited when absent. The
      // top level is the default, not a floor -- a preset that says 0.8 means
      // 0.8 while it is selected, and says nothing about the rest of the time.
      ...(preset.autoSwitch === undefined
        ? {}
        : { autoSwitch: preset.autoSwitch }),
      ...(preset.switchAt === undefined ? {} : { switchAt: preset.switchAt }),
      ...(preset.switchWindow === undefined
        ? {}
        : { switchWindow: preset.switchWindow }),
      ...(preset.ejectFor === undefined ? {} : { ejectFor: preset.ejectFor }),
      // A preset declares either a flat list or tiers, never a mix: letting a
      // preset's accounts sit alongside inherited pools would make the effective
      // set depend on settings the preset never mentioned.
      ...(preset.pools
        ? { pools: preset.pools, accounts: [] }
        : {
            accounts: preset.accounts ?? [],
            pools: [],
            // Carried through so `weighted` means something on a flat preset:
            // without it the synthesised pool has no weights, every account
            // weighs 1, and the strategy is round-robin reporting itself as
            // weighted. Inherited when the preset names none, like every other
            // override here -- a weight for an account the preset does not use
            // simply never applies, so inheriting costs nothing and keeps one
            // rule instead of an exception.
            ...(preset.weights ? { weights: preset.weights } : {}),
          }),
    },
    preset: chosen,
  }
}

/**
 * How the current selection reads, in the same words the status line uses.
 *
 * Shared so a toast and the provider label cannot describe the same state
 * differently — the toast exists precisely because the label cannot be rewritten
 * mid-session, and two descriptions of one thing would defeat the point.
 */
export function describeSelection(
  cfg: ClaudeAuthConfig,
  persisted: string | null,
  /** The pinned account's label. A pin names an account, so name it. */
  pinnedLabel?: string,
): string {
  // Short on purpose. This string becomes the provider name, which OpenCode
  // renders under the prompt and writes exactly once per instance -- it cannot
  // be refreshed, so it must not imply live state. The preset's own name says
  // which policy is in force without spending a line on describing it; the
  // account, both quota windows and the request share are live in the sidebar,
  // which is where a reader should look for anything that changes.
  if (persisted === AUTO_SOURCE) return "LB: auto"
  if (persisted?.startsWith(PRESET_PREFIX)) {
    return `LB: ${persisted.slice(PRESET_PREFIX.length)}`
  }
  if (cfg.preset) {
    return `LB: ${cfg.preset}`
  }
  return pinnedLabel ?? "one account"
}

/** The preset in force, or null. */
export function activePreset(): string | null {
  return resolveActiveConfig(
    getConfig(),
    liveSelection(loadPersistedAccountSource(), listAccounts()),
  ).preset
}

/**
 * Can this account's stored credentials serve a request?
 *
 * An account with generous headroom and a token that expired days ago is not a
 * candidate just because its quota looks good — that was a real defect found by
 * pointing the balancer at a live Keychain, where one entry had been expired for
 * over two days and still assessed as healthy. A token with no expiry is a
 * long-lived one and is taken at face value.
 */
export function credentialState(
  account: ClaudeAccount,
  nowMs: number = Date.now(),
): CredentialState {
  const creds = account.credentials
  if (!creds?.accessToken) return "unusable"
  if (creds.expiresAt === undefined) return "ok"
  if (creds.expiresAt > nowMs) return "ok"
  return creds.refreshToken ? "refreshable" : "unusable"
}

/**
 * Re-evaluate which account should serve requests, and move if the answer
 * changed.
 *
 * Returns the decision when a move happened, otherwise undefined. Never
 * throws: this runs on the credential path, where a bookkeeping failure must
 * not become a failed request.
 */
/**
 * The selection currently in force, as a comparable key.
 *
 * Tracked so a *changed* selection is honoured even when `autoSwitch` is off.
 * `autoSwitch` governs whether the plugin moves accounts on its own initiative;
 * it must not also decide whether an explicit choice is obeyed, or picking a
 * preset would silently do nothing.
 */
let lastSelection: string | null = null

/** Test seam. */
export function resetSelectionMemo(): void {
  lastSelection = null
}

export function maybeRotate(
  trigger: string,
  opts: { force?: boolean } = {},
): Decision | undefined {
  try {
    const persisted = loadPersistedAccountSource()
    const raw = getConfig()

    // Re-read on every call, so a selection changed from outside this process —
    // by an edit to the config file, or by an external CLI writing the
    // state file — is picked up on the next request without an auth flow, and
    // therefore without OpenCode re-initialising the provider and cancelling
    // whatever the agent had in flight.
    const selection = `${persisted ?? ""}|${raw.preset}`
    const changed = lastSelection !== null && selection !== lastSelection
    lastSelection = selection

    const wanted = pinOf(persisted)
    if (changed && wanted && !listAccounts().some((a) => a.source === wanted)) {
      // Pinned in the switcher right after a login this process has not seen.
      refreshAccountsList(true)
    }
    const accounts = listAccounts()
    const live = liveSelection(persisted, accounts)
    const pin = pinOf(live)
    const { cfg, preset } = resolveActiveConfig(raw, live)
    const active = getActiveAccount()?.source ?? null

    // A pin is obeyed, not balanced: the pinned account serves even when it is
    // spent, and whatever moved the process off it is undone here.
    const obeyed: Decision | undefined =
      pin && active !== pin && (raw.pinBlocksRotation || changed || opts.force)
        ? {
            source: pin,
            pool: "pinned",
            strategy: cfg.strategy,
            changed: true,
            reason: "pinned by the operator",
          }
        : undefined
    if (obeyed) {
      setActiveAccountSource(obeyed.source)
      log("pin_applied", { trigger, from: active, to: obeyed.source })
      recordRotation({
        from_account: active,
        to_account: obeyed.source,
        trigger,
        strategy: obeyed.strategy,
        pool: obeyed.pool,
      })
    }
    if (changed) {
      log("selection_changed", { trigger, selection, preset })
      // The status line cannot be rewritten mid-session, so without this a
      // change made by `pnpm lb` or claude_accounts_switch is invisible: the label
      // would keep advertising the arrangement that was in force at start-up.
      emitNotice({
        kind: "selection-changed",
        what: describeSelection(
          raw,
          persisted,
          getActiveAccount()?.label ?? undefined,
        ),
        nowOn: getActiveAccount()?.label ?? "an account",
      })
    }

    if (obeyed) return obeyed

    // `autoSwitch` decides only whether the plugin moves on its OWN initiative.
    // An explicit selection — chosen now, or in force at start-up — is obeyed
    // either way, otherwise picking a preset would appear to do nothing.
    if (!cfg.autoSwitch && !changed && !opts.force) return undefined

    // A pin names one account. Moving off it would answer a question the
    // operator already answered, so threshold and refusal are ignored while one
    // is set.
    if (pin && cfg.pinBlocksRotation) {
      log("rotate_blocked_by_pin", { trigger, pinned: persisted })
      return undefined
    }

    if (accounts.length <= 1) return undefined

    // Only `least-used` reads the usage log, so only it pays for it.
    const wantsUsage =
      cfg.strategy === "least-used" ||
      cfg.pools.some((p) => p.strategy === "least-used")
    const decision = selectAccount(
      accounts.map((a) => ({
        source: a.source,
        label: a.label,
        credential: credentialState(a),
      })),
      readQuotaCache(),
      cfg,
      active,
      Date.now(),
      { usage: wantsUsage ? currentUsageIndex() : {} },
    )
    if (!decision || !decision.changed) return undefined

    // Every account is spent: moving achieves nothing except a cold prompt
    // cache on an account that will refuse the request too. Stay put and let
    // the advisory toast explain the wait.
    if (decision.pool === "over-threshold") {
      log("rotate_over_threshold", {
        trigger,
        to: decision.source,
        reason: decision.reason,
      })
      // Falls through: this is a real, serving account, just a full-ish one.
    }

    if (decision.pool === "exhausted") {
      log("rotate_skipped_all_spent", {
        trigger,
        active,
        soonest: decision.source,
        reason: decision.reason,
      })
      // Report WHICH window bound, and what the other one still holds. A 5-hour
      // limit can be full while the weekly budget is barely touched, and a bare
      // "all accounts spent" makes that look like the balancer refusing an
      // account that plainly has quota left.
      const q = quotaEntry(readQuotaCache(), decision.source)
      const w = q ? bindingWindow(q) : undefined
      const isFiveHour = w !== undefined && w === q?.fiveHour
      // The server names the limit that actually bound. Deriving it from the
      // configured switchWindow announced "the 5h limit" while two of three
      // accounts were held by their weekly one, and a third by its session.
      const named = q?.activeLimits?.find(
        (l) => l.severity === "critical",
      )?.kind
      const other = isFiveHour ? q?.sevenDay : q?.fiveHour
      emitNotice({
        kind: "accounts-exhausted",
        soonestSource: decision.source,
        ...(w?.resetsAt ? { resetsAt: w.resetsAt } : {}),
        ...(w
          ? {
              window: named ?? (isFiveHour ? "5h" : "weekly"),
              utilization: w.utilization,
            }
          : {}),
        ...(other
          ? {
              otherWindow: isFiveHour ? "weekly" : "5h",
              otherUtilization: other.utilization,
            }
          : {}),
      })
      return undefined
    }

    const from = active
    setActiveAccountSource(decision.source)

    // Deliberately NOT saveAccountSource(): the persisted value is the user's
    // declared choice from the switcher, restored at start-up. A rotation is
    // this process's runtime decision — persisting it would let one OpenCode
    // window's exhaustion silently move every future window, and would erase a
    // pin the user set on purpose.
    //
    // Deliberately NOT syncAuthJson() either. That file is OpenCode's own
    // credential store, read while it constructs the provider. Rewriting it on
    // every rotation meant authorize() handed OpenCode one account's tokens and
    // a rotation replaced them microseconds later — five rewrites in thirteen
    // seconds, flip-flopping between accounts, observed while the provider was
    // being rebuilt after Provider Connect. Nothing needs it: the token is
    // resolved per request inside this plugin's own fetch, so the active
    // account is honoured without OpenCode's copy changing at all.

    log("rotate_applied", {
      trigger,
      preset,
      from,
      to: decision.source,
      pool: decision.pool,
      strategy: decision.strategy,
      reason: decision.reason,
    })

    recordRotation({
      from_account: from,
      to_account: decision.source,
      trigger,
      strategy: decision.strategy,
      pool: decision.pool,
    })

    if (from) {
      const fromLabel = accounts.find((a) => a.source === from)?.label
      const toLabel = accounts.find((a) => a.source === decision.source)?.label
      emitNotice({
        kind: "account-rotated",
        fromSource: from,
        toSource: decision.source,
        ...(fromLabel ? { fromLabel } : {}),
        ...(toLabel ? { toLabel } : {}),
        reason: reasonForPrevious(from, trigger),
        pool: decision.pool,
        strategy: decision.strategy,
      })
    }

    return decision
  } catch (err) {
    log("rotate_failed", {
      trigger,
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/**
 * Phrase why the account being left behind was abandoned, for the toast.
 *
 * Read from the cache rather than passed in, so the message reports what was
 * actually measured instead of restating the strategy's own summary.
 */
function reasonForPrevious(source: string, trigger: string): string {
  if (trigger === "429") return "was refused (429)"
  try {
    const cfg = getConfig()
    const q = quotaEntry(readQuotaCache(), source)
    if (!q) return "is unavailable"
    const w =
      cfg.switchWindow === "7d"
        ? q.sevenDay
        : cfg.switchWindow === "5h"
          ? q.fiveHour
          : (q.sevenDay?.utilization ?? 0) > (q.fiveHour?.utilization ?? 0)
            ? q.sevenDay
            : q.fiveHour
    if (!w) return "is spent"
    const window = cfg.switchWindow === "binding" ? "quota" : cfg.switchWindow
    return `hit ${Math.round(w.utilization * 100)}% of its ${window} limit`
  } catch {
    return "is spent"
  }
}

/**
 * Record a refusal against `source` and rotate away from it.
 *
 * Usually the rate-limit headers explain the refusal — a window at its limit,
 * with a reset epoch — and health then follows from the quota cache with nothing
 * extra stored.
 *
 * But a refusal can also arrive that the headers call `allowed`. A monthly spend
 * cap does exactly this: observed live as `status=allowed 5h=37%` alongside a
 * 429 reading "would exceed your account's monthly spend limit". Trusting the
 * headers there leaves the account looking perfectly usable, so the balancer
 * picks it again, and again. When the headers and the response disagree, the
 * response is what actually happened: eject the account explicitly.
 */
export function noteRejection(
  source: string | null,
  headers: HeaderLike,
): Decision | undefined {
  const cfg = getConfig()
  if (!cfg.switchOn429) return undefined
  if (!source) return undefined

  let dated = false
  let explained = false

  try {
    const quota = parseQuotaHeaders(headers)
    if (quota) {
      writeQuotaForAccount(source, quota)
      dated =
        (quota.fiveHour?.resetsAt ?? quota.sevenDay?.resetsAt) !== undefined

      // Do the headers account for the refusal? A window out of room, or the
      // server saying `rejected`, explains it. Anything else means the limit
      // that bit is one these headers do not describe.
      const windows = [quota.fiveHour, quota.sevenDay].filter(
        (w): w is NonNullable<typeof w> => w !== undefined,
      )
      explained = windows.some(
        (w) => w.status === "rejected" || w.utilization >= cfg.switchAt,
      )
    }
  } catch {
    // fall through to an untimed ejection
  }

  let retryAfterMs: number | undefined
  const raw = headers.get?.("retry-after")
  if (raw) {
    const secs = Number.parseFloat(raw)
    if (Number.isFinite(secs) && secs > 0) retryAfterMs = secs * 1000
  }

  if (!dated || !explained) {
    // Prefer the server's own retry-after over our backoff: it knows when it
    // will accept traffic again, and we would be guessing.
    const e = eject(source, cfg, Date.now(), retryAfterMs)
    log("rotate_ejected", {
      source,
      untilMs: e.until,
      consecutive: e.count,
      reason: explained
        ? "refusal carried no reset time"
        : "refused while the headers reported room — a limit they do not describe",
      retryAfterMs: retryAfterMs ?? null,
    })
  }

  return maybeRotate("429")
}

/** An account that just served a request is not ejected. */
export function noteSuccess(source: string | null): void {
  if (source) clearEjection(source)
}

/** The accounts the current selection covers, and its config. */
function selectedMembers(nowMs: number = Date.now()) {
  const accounts = listAccounts()
  const { cfg } = resolveActiveConfig(
    getConfig(),
    liveSelection(loadPersistedAccountSource(), accounts, nowMs),
  )
  const all = accounts.map((a) => ({
    source: a.source,
    label: a.label,
    credential: credentialState(a, nowMs),
  }))
  const inPool = new Set(resolvePools(all, cfg).flatMap((p) => p.accounts))
  return { cfg, members: all.filter((m) => inPool.has(m.source)) }
}

/**
 * Whether anything in the current selection can serve, and which account is
 * back first when nothing can. Shared by the 429 rewrite and the sidebar, so
 * the two never disagree. Never throws.
 */
export function selectionRecovery(nowMs: number = Date.now()): {
  anyUsable: boolean
  next?: { name: string; at: number }
} {
  try {
    const { cfg, members } = selectedMembers(nowMs)
    const cache = readQuotaCache()
    const anyUsable = assess(members, cache, cfg, nowMs).some((h) => h.healthy)
    const first = recoveryTimes(members, cache, cfg, nowMs)[0]
    if (!first) return { anyUsable }
    const id = accountKey(first.source)
    const name =
      cfg.accountIds[id]?.name ??
      members.find((m) => m.source === first.source)?.label ??
      id
    return { anyUsable, next: { name, at: first.at } }
  } catch {
    return { anyUsable: true }
  }
}

/**
 * The retry to hand OpenCode when the request was refused on every account it
 * could try: the selection's next account back, and when. Never throws.
 */
let spentSince: number | undefined

/** The pool answered again: the next spent stretch is paced from its own start. */
export function clearSpentSince(): void {
  spentSince = undefined
}

export function spentRetryNow(
  serverRetryAfterS?: number,
  nowMs: number = Date.now(),
): { retryAfterS: number; message: string } {
  spentSince ??= nowMs
  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
  return spentRetry(
    selectionRecovery(nowMs).next,
    nowMs,
    clock,
    serverRetryAfterS,
    undefined,
    spentSince,
  )
}
