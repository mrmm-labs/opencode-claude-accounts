/**
 * Tools the plugin registers with OpenCode.
 *
 * These are the `pnpm lb` / `pnpm usage` surfaces, reachable from inside a
 * session: they read and write the same selection file and usage log, so there
 * is one mechanism with two front doors rather than two implementations.
 *
 * They register through the plugin's own `tool` hook rather than a separate MCP
 * server. An MCP server would be a second process, its own lifecycle and its own
 * entry in `opencode.jsonc`, to expose functions that already live in this
 * process and read this plugin's state — the extra hop buys nothing.
 *
 * Two consequences worth being deliberate about, because they cut against
 * keeping the balancer invisible:
 *
 *   - every tool's description is in the model's context for the whole session,
 *   - the agent can call them, so it can move accounts on its own.
 *
 * Neither is free, which is why `"tools": false` turns the whole set off and
 * leaves the CLI. Selecting through these tools is still transparent in the way
 * that matters: it writes a file, so nothing is re-registered and nothing in
 * flight is cancelled — unlike choosing in `opencode auth login`.
 */

import { tool } from "@opencode-ai/plugin"
import { z } from "zod"

import { assess, orderByConfig, resolveRef } from "../balance/balancer.ts"
import { ceilingFor } from "../balance/caps.ts"
import { cacheBreakdown, cacheImpact } from "../balance/cache-stats.ts"
import { requestsFromUsage, toCacheRows } from "../tui/caps-ui.ts"
import { accountDetail } from "../tui/chip.ts"
import { readIdentityCache } from "../balance/identity.ts"
import {
  allowReserve,
  boundSource,
  reserveAllowed,
  revokeReserve,
} from "../balance/sessions.ts"
import { readShapeFile } from "../introspect.ts"
import { log } from "../logger.ts"
import { accountKey } from "../balance/account-key.ts"
import { getConfig } from "../config.ts"
import {
  AUTO_SOURCE,
  PRESET_PREFIX,
  getActiveAccount,
  listAccounts,
  loadPersistedAccountSource,
  saveAccountSource,
} from "../credentials.ts"
import {
  formatQuotaPrefix,
  quotaEntry,
  readQuotaCache,
} from "../balance/quota.ts"
import { quotaAge, recoverLogins } from "../balance/freshness.ts"
import { refreshAccount } from "../keychain.ts"
import {
  cacheAccountLines,
  cacheSessionLines,
  parseWindowMs,
  reserveRefusal,
  spoolStatusLine,
} from "./tools-format.ts"
import { readHeadersFile } from "../otel.ts"
import { otelSpool, spoolHealth } from "../spool.ts"
import { dataFile } from "../paths.ts"
import {
  credentialState,
  maybeRotate,
  resolveActiveConfig,
} from "../balance/rotate.ts"
import { currentUsageIndex, readUsage, summarize } from "../balance/usage.ts"
import { groupRows } from "../tui/groups.ts"
import { burnReport, formatBurn } from "../tui/burn.ts"
import {
  capacity,
  formatCapacity,
  formatWorkReport,
  workReport,
} from "../tui/capacity.ts"
import { appendWork, loadInputs } from "../tui/capacity-data.ts"
import { resetClock } from "../tui/chip.ts"

const pool = () => listAccounts().map((a) => a.source)
const clock = (epoch: number) => resetClock(epoch)
const accountName = (source: string) =>
  getConfig().accountIds[accountKey(source)]?.name ??
  listAccounts().find((a) => a.source === source)?.label ??
  accountKey(source)

const members = () =>
  listAccounts().map((a) => ({ source: a.source, label: a.label }))

function describeSelection(value: string | null): string {
  const cfg = getConfig()
  if (!value) return "none — the config decides"
  if (value === AUTO_SOURCE) return `auto (${cfg.strategy})`
  if (value.startsWith(PRESET_PREFIX)) {
    const name = value.slice(PRESET_PREFIX.length)
    const p = cfg.presets[name]
    return p
      ? `preset "${p.label ?? name}" (${p.strategy ?? cfg.strategy})`
      : `preset "${name}" — NOT DEFINED, so it is ignored`
  }
  return `pinned to ${members().find((m) => m.source === value)?.label ?? value}`
}

const pct = (n: number) => `${Math.round(n * 100)}%`

export const claudeAccountsTools = {
  claude_accounts_status: tool({
    description:
      "Report which Claude account is serving requests right now, what is selected (a preset, auto, or a pin), each account's quota, its usage ceiling and reserved state, whether this session may spend reserved quota, and whether automatic rotation is enabled. Read-only.",
    args: {},
    async execute(_args, ctx) {
      const selection = loadPersistedAccountSource()
      const { cfg, preset } = resolveActiveConfig(getConfig(), selection)
      const active = getActiveAccount()
      // A re-login is invisible to the flag until the Keychain is read again.
      await recoverLogins({
        accounts: listAccounts,
        read: (a) => refreshAccount(a.source, a.configDir),
      })
      const quota = readQuotaCache()
      const overrideOn = ctx?.sessionID ? reserveAllowed(ctx.sessionID) : false

      // The balancer's own verdict, so this reports what would actually happen
      // rather than a figure the reader has to re-apply the rules to.
      const health = new Map(
        assess(
          listAccounts().map((a) => ({
            source: a.source,
            label: a.label,
            id: accountKey(a.source),
            credential: credentialState(a),
          })),
          quota,
          cfg,
        ).map((h) => [h.source, h]),
      )

      // Sessions bind to their own account; the process-wide active one is only
      // what an unbound request would get.
      const bound = ctx?.sessionID ? boundSource(ctx.sessionID) : undefined
      const servingSource = bound ?? active?.source
      const serving = members().find((m) => m.source === servingSource)
      const nameOf = (source: string, label?: string) =>
        cfg.accountIds[accountKey(source)]?.name ?? label ?? source

      const since = Date.now() - 24 * 60 * 60_000
      // Shapes exist only while captureRequests is on; without them every
      // unexplained miss reads as a prefix change.
      const day = toCacheRows(
        requestsFromUsage(readUsage(since)),
        readShapeFile().filter((s) => s.created_at >= since),
      )
      const ci = cacheImpact(day)
      const misses = Object.entries(ci.byCause)
        .map(([c, v]) => `${c} ${v.n}`)
        .join(", ")

      const lines = [
        `serving now: ${serving ? `${accountKey(serving.source)} (${nameOf(serving.source, serving.label)})${bound ? " — bound to this session" : ""}` : "none"}`,
        `selection:   ${describeSelection(selection)}`,
        `strategy:    ${cfg.strategy}${preset ? ` (from preset "${preset}")` : ""}`,
        `autoSwitch:  ${cfg.autoSwitch} — moves by itself at ${Math.round(cfg.switchAt * 100)}% of ${cfg.switchWindow}, on429 ${cfg.switchOn429}`,
        `caps:        capMode ${cfg.capMode}; this session may spend reserved quota: ${overrideOn}`,
        `cache 24h:   ${ci.requests ? `${pct(ci.hitRate)} hit, saves ${pct(ci.saved)} of input cost over ${ci.requests} req; misses: ${misses || "none"}` : "no requests with token data"}`,
        `optimise:    cacheTtl ${cfg.cacheTtl} (1h on ${ci.ttl1h.requests} req); contextEditing ${cfg.contextEditing ? "on" : "off"} (applied ${ci.contextEdited} req); bindBy ${cfg.bindBy} — change with /cc-cache or /cc-config`,
        "",
        "accounts (* = serving this session):",
      ]
      const spool = spoolStatusLine(
        spoolHealth(otelSpool(), dataFile("otel-spool-sample.json")),
        Boolean(cfg.otel.endpoint),
      )
      if (spool) lines.splice(lines.length - 2, 0, spool)
      const headersProblem = cfg.otel.headersFile
        ? readHeadersFile(cfg.otel.headersFile).problem
        : undefined
      if (headersProblem)
        lines.splice(
          lines.length - 2,
          0,
          `otel headers: WARNING: ${headersProblem}; nothing is sent`,
        )

      const ceilingLabel = (id: string): string => {
        const c5 = ceilingFor(cfg, id, "5h")
        const c7 = ceilingFor(cfg, id, "7d")
        if (c5 >= 1 && c7 >= 1) return ""
        const parts: string[] = []
        if (c5 < 1) parts.push(`5h<=${Math.round(c5 * 100)}%`)
        if (c7 < 1) parts.push(`7d<=${Math.round(c7 * 100)}%`)
        return ` ceiling ${parts.join(" ")}`
      }

      const identities = readIdentityCache()
      for (const m of orderByConfig(members(), cfg.accounts, cfg.groups)) {
        const h = health.get(m.source)
        const verdict = h?.reserved
          ? `reserved — ${h.reason}`
          : h?.healthy
            ? "usable"
            : `unusable — ${h?.reason ?? "?"}`
        lines.push(
          `  ${m.source === servingSource ? "*" : " "} ${accountKey(m.source).padEnd(16)} ${nameOf(m.source, m.label).padEnd(32)} ${(formatQuotaPrefix(quotaEntry(quota, m.source)) || "[no reading]").padEnd(16)} ${verdict}${ceilingLabel(accountKey(m.source))}`,
        )
        const detail = [
          quotaAge(quotaEntry(quota, m.source)),
          accountDetail(quota, m.source, identities[m.source]),
        ]
          .filter(Boolean)
          .join(" · ")
        if (detail) lines.push(`      ${detail}`)
      }

      const groups = groupRows({
        groups: cfg.groups,
        accounts: orderByConfig(members(), cfg.accounts, cfg.groups).map(
          (m) => ({ source: m.source, label: m.label ?? m.source }),
        ),
        quota,
        requests: Object.fromEntries(
          Object.entries(currentUsageIndex()).map(([k, v]) => [k, v.requests]),
        ),
        resolve: (ref) => resolveRef(ref, members()),
        thresholds: {
          warnAt: cfg.quotaWarnAt,
          weeklyWarnAt: cfg.quotaWeeklyWarnAt,
        },
      })
      if (groups.length > 0) {
        lines.push("", "groups (room in accounts; worst state):")
        for (const g of groups) {
          lines.push(
            `  ${g.title.padEnd(16)} ${`${g.count}  ${g.summary}  ${g.share}`.padEnd(48)} ${g.health.padEnd(8)} ${g.sources.map((s) => accountKey(s)).join(", ") || "(no live account)"}`,
          )
        }
      }

      if (ci.requests > 0) {
        const b = cacheBreakdown(day)
        const order = orderByConfig(members(), cfg.accounts, cfg.groups).map(
          (m) => accountKey(m.source),
        )
        const sessions = cacheSessionLines(b)
        lines.push(
          "",
          "cache by account, 24h (share of input read from cache):",
          ...cacheAccountLines(
            b,
            order,
            (id) => cfg.accountIds[id]?.name ?? "",
          ),
          "",
          "sessions with the most cache misses, 24h:",
          ...(sessions.length ? sessions : ["  none"]),
        )
      }

      const presets = Object.entries(cfg.presets)
      if (presets.length > 0) {
        lines.push("", "presets:")
        for (const [name, p] of presets) {
          const n = p.pools
            ? p.pools.reduce((t, x) => t + x.accounts.length, 0)
            : (p.accounts?.length ?? 0)
          lines.push(
            `  ${name.padEnd(20)} ${(p.strategy ?? cfg.strategy).padEnd(13)} ${n} accounts`,
          )
        }
      }

      return lines.join("\n")
    },
  }),

  claude_accounts_switch: tool({
    description:
      'Choose which Claude account serves requests: a preset name, an account (exact Keychain source or a unique fragment of its label), "auto" to let the strategy decide, or "clear" to fall back to the config. Applies to the next request without re-authenticating, so nothing in flight is cancelled.',
    args: {
      target: z
        .string()
        .describe(
          'preset name, account name or label fragment, "auto", or "clear"',
        ),
    },
    async execute({ target }) {
      const cfg = getConfig()
      const choice = target.trim()

      if (choice === "clear") {
        saveAccountSource("")
        maybeRotate("tool-clear", { force: true })
        return `Selection cleared — the config decides. Now on ${getActiveAccount()?.label ?? "none"}.`
      }

      if (choice === "auto") {
        saveAccountSource(AUTO_SOURCE)
        maybeRotate("tool-auto", { force: true })
        return `Auto (${cfg.strategy}). Now on ${getActiveAccount()?.label ?? "none"}.`
      }

      if (cfg.presets[choice]) {
        saveAccountSource(`${PRESET_PREFIX}${choice}`)
        maybeRotate("tool-preset", { force: true })
        const p = cfg.presets[choice]!
        return `Preset "${p.label ?? choice}" (${p.strategy ?? cfg.strategy}). Now on ${getActiveAccount()?.label ?? "none"}.`
      }

      const source = resolveRef(choice, members())
      if (!source) {
        const known = Object.keys(cfg.presets).join(", ") || "(none)"
        return `No preset or account matches "${choice}". Presets: ${known}. Accounts: ${members()
          .map((m) => m.label ?? m.source)
          .join(", ")}`
      }

      saveAccountSource(source)
      maybeRotate("tool-pin", { force: true })
      return `Pinned to ${members().find((m) => m.source === source)?.label ?? source}.`
    },
  }),

  claude_accounts_use_reserve: tool({
    description:
      "Turn this session's reserved-quota override on or off. When on, this session may draw on accounts that are past their configured usage ceiling (their reserved quota) once no free account is left — including in hard cap mode. Affects only this session, and is forgotten after an hour idle. Spending reserved quota may consume a teammate's share, so every change is logged. Turning it on is refused unless the operator set agentReserve: true.",
    args: {
      state: z
        .enum(["on", "off"])
        .describe(
          '"on" to allow spending reserved quota this session, "off" to stop',
        ),
    },
    async execute({ state }, ctx) {
      const sessionId = ctx?.sessionID
      if (!sessionId) {
        return "No session in context, so the reserved-quota override cannot be set."
      }
      const refused = reserveRefusal(state, getConfig().agentReserve)
      if (refused) {
        log("reserve_override_refused", { session: sessionId, state })
        return refused
      }
      if (state === "on") allowReserve(sessionId)
      else revokeReserve(sessionId)
      log("reserve_override", { session: sessionId, state })
      return state === "on"
        ? "Reserved quota enabled for this session. It will spend accounts past their ceiling once nothing free is left."
        : "Reserved quota disabled for this session."
    },
  }),

  claude_accounts_usage: tool({
    description:
      "Report per-account Claude usage over a window: requests served, share, refusals, errors, average latency, and how often the balancer rotated. Read-only.",
    args: {
      window: z
        .string()
        .optional()
        .describe('time window such as "1h", "24h", "7d" (default 24h)'),
    },
    async execute({ window }) {
      const spec = window && /^\d+[smhd]$/.test(window) ? window : "24h"
      const since = Date.now() - parseWindowMs(window)
      const summary = summarize(readUsage(since), since)

      if (summary.accounts.length === 0) {
        return `No Claude requests recorded in the last ${spec}.`
      }

      const total = summary.accounts.reduce((n, a) => n + a.requests, 0)
      const lines = [`Per-account usage, last ${spec} (${total} requests)`, ""]
      for (const a of summary.accounts) {
        lines.push(
          `  ${a.account.slice(-30).padEnd(30)} ${String(a.requests).padStart(5)} ${`${Math.round((a.requests / total) * 100)}%`.padStart(5)}  429:${a.refusals} err:${a.errors} avg:${a.avg_duration_ms}ms`,
        )
      }
      lines.push("", `rotations: ${summary.rotations}`)
      for (const [trigger, n] of Object.entries(summary.by_trigger)) {
        lines.push(`  ${trigger}: ${n}`)
      }

      return lines.join("\n")
    },
  }),

  claude_accounts_burn: tool({
    description:
      'How fast a session (and its subagents) is draining the Claude accounts, as a share of one account\'s window per hour (5h and 7d), tokens per hour by model, now vs typical with a trend, and the odds the pool lasts until the reset. It also covers the weekly window: per account the 7d use, reset and attributed burn, and the time to weekly exhaustion of the pool. scope "all" lists every session active on this machine plus outside load. Read-only.',
    args: {
      session: z.string().optional().describe("session id (default: this one)"),
      include_subsessions: z
        .boolean()
        .optional()
        .describe("count the session's subagents too (default true)"),
      scope: z
        .enum(["session", "all"])
        .optional()
        .describe('"all" = every active session on this machine'),
      active_minutes: z
        .number()
        .optional()
        .describe('with scope "all": how recent counts as active (default 30)'),
    },
    async execute(args, ctx) {
      const inp = loadInputs(pool())
      return formatBurn(
        burnReport(inp, {
          session: args.session ?? ctx?.sessionID,
          includeSub: args.include_subsessions ?? true,
          scope: args.scope ?? "session",
          activeMin: args.active_minutes ?? 30,
        }),
        clock,
        accountName,
      )
    },
  }),

  claude_accounts_capacity: tool({
    description:
      "How many more concurrent subagents per model the Claude pool can carry until the next reset without running dry, at P50/P80/P90 (advice at the configured confidence), given outside and all-session load, taking the tighter of the 5h and 7d windows and saying which binds. Optionally size specific work. Budget only: the dispatcher chooses the model. Read-only.",
    args: {
      model: z
        .string()
        .optional()
        .describe("opus, sonnet or haiku (default: all)"),
      work: z
        .object({
          complexity: z
            .enum(["trivial", "small", "medium", "large"])
            .optional(),
          est_input_tokens: z.number().optional(),
          est_output_tokens: z.number().optional(),
          agent: z.string().optional().describe("agent type, e.g. general"),
        })
        .optional(),
    },
    async execute(args) {
      const w = args.work
      const c = capacity(loadInputs(pool()), {
        confidence: getConfig().capacityConfidence,
        ...(args.model ? { model: args.model } : {}),
        ...(w
          ? {
              work: {
                ...(w.complexity ? { complexity: w.complexity } : {}),
                ...(w.est_input_tokens !== undefined
                  ? { estIn: w.est_input_tokens }
                  : {}),
                ...(w.est_output_tokens !== undefined
                  ? { estOut: w.est_output_tokens }
                  : {}),
                ...(w.agent ? { agent: w.agent } : {}),
              },
            }
          : {}),
      })
      return formatCapacity(c, clock)
    },
  }),

  claude_accounts_work_report: tool({
    description:
      "At the end of a piece of work or a subagent: its tokens in and out, the utilisation it used, its burn rate, and whether the pool's pace rose or fell since it started. Also stored as a training sample for the capacity advice; pass the work's complexity and estimates to make the sample count.",
    args: {
      session: z.string().optional().describe("session id (default: this one)"),
      include_subsessions: z.boolean().optional().describe("default true"),
      complexity: z.enum(["trivial", "small", "medium", "large"]).optional(),
      est_input_tokens: z.number().optional(),
      est_output_tokens: z.number().optional(),
      agent: z.string().optional(),
    },
    async execute(args, ctx) {
      const id = args.session ?? ctx?.sessionID
      if (!id) return "No session to report on."
      const inp = loadInputs(pool())
      const r = workReport(inp, id, args.include_subsessions ?? true, {
        ...(args.complexity ? { complexity: args.complexity } : {}),
        ...(args.est_input_tokens !== undefined
          ? { estIn: args.est_input_tokens }
          : {}),
        ...(args.est_output_tokens !== undefined
          ? { estOut: args.est_output_tokens }
          : {}),
        ...(args.agent ? { agent: args.agent } : {}),
      })
      if (!r) return `No requests recorded for ${id}.`
      appendWork(r.record)
      return formatWorkReport(r, r.sessions)
    },
  }),
}
