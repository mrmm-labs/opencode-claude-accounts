/**
 * The door: Claude for jobs that must never see a login.
 *
 * Each job gets its own address on 127.0.0.1 and a temporary pass. Behind it
 * the door picks an account the operator lent, renews its login with the same
 * function and lock the plugin uses, and sends the request the way the plugin
 * does. It never lends one account's login to another, runs the Claude CLI or
 * writes the operator's selection.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import { pipeline } from "node:stream/promises"

import {
  accountKey,
  clearEjection,
  eject,
  ejectedUntil,
  parseNonStreamUsage,
  parseQuotaHeaders,
  probeTargets,
  readQuotaCache,
  recordRequest,
  refreshQuotas,
  teeUsage,
  writeQuotaForAccount,
  type UsageTokens,
} from "../balance/index.ts"
import { isLongContextError, LONG_CONTEXT_BETAS } from "../betas.ts"
import { getConfig } from "../config.ts"
import { renewAccount } from "../credentials.ts"
import {
  readAllClaudeAccounts,
  storesPrivately,
  type ClaudeAccount,
  type ClaudeCredentials,
} from "../keychain.ts"
import { log } from "../logger.ts"
import { costUsd } from "../otel.ts"
import { prepareBody } from "../request-body.ts"
import { buildRequestHeaders, fetchWithRetry } from "../request.ts"
import { transformResponseStream } from "../transforms.ts"
import {
  bookExtra,
  hasLinkedMedia,
  hasMedia,
  nextDayS,
  settleExtra,
  worstUsd,
  type Booking,
} from "./extra.ts"
import {
  currentReading,
  judge,
  parseDoorPolicy,
  parseRunMinutes,
  type AccountPolicy,
} from "./policy.ts"
import { TOKEN_SOURCE } from "../token-file.ts"

export type DoorOptions = {
  /** Where calls go. */
  upstream?: string
  fetchImpl?: typeof fetch
  /** The logins on this machine. */
  accounts?: () => ClaudeAccount[]
  /** Renew one login: an Infinity threshold when Claude refused the one held. */
  renew?: (
    account: ClaudeAccount,
    thresholdMs: number,
  ) => ClaudeCredentials | "busy" | null
  now?: () => number
  maxBodyBytes?: number
  maxCallsPerJob?: number
  /** Give up when Claude sends nothing for this long. */
  idleMs?: number
}

export type JobRequest = {
  job: string
  /** Model ids this job may call; a trailing `*` matches any ending. */
  models: string[]
  /** How long the pass works. At most a day. */
  ttlSeconds?: number
}

export type JobAccess = { baseURL: string; pass: string; expiresAt: number }

export type Door = {
  /** Open a job, or give an open one a new pass; the old pass stops working. */
  open(request: JobRequest): Promise<JobAccess>
  /** End a job: its address, its pass and its calls under way. */
  close(job: string): Promise<void>
  closeAll(): Promise<void>
}

type Job = {
  name: string
  models: string[]
  passHash: Buffer
  expiresAt: number
  expiry?: ReturnType<typeof setTimeout>
  server: Server
  host: string
  calls: Set<AbortController>
  /** The account that served last: moving off it loses the prompt cache. */
  source?: string
}

type Lent = ClaudeAccount & { id: string; policy: AccountPolicy }

const MESSAGES = "/v1/messages"
const COUNT_TOKENS = "/v1/messages/count_tokens"
const PATHS = [MESSAGES, COUNT_TOKENS]
const TTL_S = 2 * 60 * 60
const MAX_TTL_S = 24 * 60 * 60
/** A login refused by Claude is not tried again before this. */
const LOGIN_DOWN_MS = 5 * 60_000
/** How soon an account with no usable reading is worth asking about again. */
const UNKNOWN_WAIT_S = 5 * 60
const PROBE_AGE_S = 10 * 60
const RENEW_BEFORE_MS = 60_000
/** How long a lent login must outlive a run of fixed length. */
const RUN_MARGIN_MS = 15 * 60_000
/** Paid for apart from the allowance on some accounts. */
const PAID_BETA = "context-1m-2025-08-07"
/** The request fields a job may send. Every other one may cost apart from the allowance. */
const FIELDS = new Set([
  "model",
  "messages",
  "system",
  "max_tokens",
  "stream",
  "tools",
  "tool_choice",
  "thinking",
  "temperature",
  "top_p",
  "top_k",
  "stop_sequences",
  "metadata",
  "output_config",
])
/** The betas a job may ask for; others are left out. */
const BETAS = new Set([
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "effort-2025-11-24",
  PAID_BETA,
])
/** Longer prompts need paid extra on some accounts and models. */
const MAX_FREE_PROMPT = 200_000
/** Everything else, such as the organisation or its limits, is not the job's. */
const KEEP_RESPONSE = ["content-type", "request-id", "retry-after"]

const hash = (s: string): Buffer => createHash("sha256").update(s).digest()

const allows = (models: string[], model: string): boolean =>
  models.some((m) =>
    m.endsWith("*") ? model.startsWith(m.slice(0, -1)) : m === model,
  )

/** Why a job may not send this body, or undefined when it may. */
function refusedPart(
  body: Record<string, unknown>,
  models: string[],
): string | undefined {
  const field = Object.keys(body).find((k) => !FIELDS.has(k))
  if (field !== undefined) return "a request field that is not taken"
  const output = body.output_config
  if (
    output !== undefined &&
    (!output ||
      typeof output !== "object" ||
      Object.keys(output).some((k) => k !== "effort"))
  ) {
    return "an output_config that is not taken"
  }
  if (body.tools === undefined) return undefined
  if (!Array.isArray(body.tools)) return "tools that are not a list"
  for (const t of body.tools as unknown[]) {
    if (!t || typeof t !== "object") return "a tool that is not an object"
    // Claude's own tools can call other models or are paid for apart.
    if ("type" in t && t.type !== "custom") return "a tool that is not its own"
    if (
      "model" in t &&
      !(typeof t.model === "string" && allows(models, t.model))
    ) {
      return "a tool with a model it may not use"
    }
  }
  return undefined
}
function refuse(
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    "content-type": "application/json",
    // The rest of a refused body is not read.
    connection: "close",
    "x-door-unsent": "1",
    ...headers,
  })
  res.end(
    JSON.stringify({
      type: "error",
      error: { type, message: `door: ${message}` },
    }),
  )
}

/** The body, or null when it passes `max` bytes. */
async function readBody(
  req: IncomingMessage,
  max: number,
): Promise<string | null> {
  if (Number(req.headers["content-length"] ?? 0) > max) return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += (c as Buffer).length
    if (size > max) return null
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export function openDoor(options: DoorOptions = {}): Door {
  const {
    upstream = "https://api.anthropic.com",
    fetchImpl = fetch,
    accounts = readAllClaudeAccounts,
    now = Date.now,
    maxBodyBytes = 64 << 20,
    maxCallsPerJob = 8,
    idleMs = 15 * 60_000,
  } = options
  const renew =
    options.renew ??
    ((a: ClaudeAccount, thresholdMs: number) =>
      // Rather no renewal than a login in a process argument.
      storesPrivately(a.source) ? renewAccount(a, thresholdMs) : null)
  const runMinutes = parseRunMinutes(getConfig().door)
  const runEnds =
    runMinutes === undefined ? undefined : now() + runMinutes * 60_000
  const nowS = (): number => Math.floor(now() / 1000)
  const jobs = new Map<string, Job>()
  const loginDown = new Map<string, number>()

  // A policy that cannot be read stops the start, not the first job.
  const atStart = parseDoorPolicy(getConfig().door)

  let known: ClaudeAccount[] = []
  let readAt = Number.NEGATIVE_INFINITY
  /** The accounts lent to jobs. Logins are read again only when one is missing. */
  function lent(): Lent[] {
    const policy = Object.entries(
      // A run of fixed length was checked at its start for these accounts only.
      runEnds === undefined ? parseDoorPolicy(getConfig().door) : atStart,
    ).filter(([, p]) => p.enabled)
    const find = (): Lent[] =>
      policy.flatMap(([ref, p]) => {
        const a = known.find(
          (k) => k.source === ref || accountKey(k.source) === ref,
        )
        // The same object each time: a renewal updates its login in place.
        return a
          ? [Object.assign(a, { id: accountKey(a.source), policy: p })]
          : []
      })
    const found = find()
    if (found.length === policy.length || now() - readAt < LOGIN_DOWN_MS) {
      return found
    }
    readAt = now()
    try {
      // A mounted token is not lent: the door would hold it after its file went.
      known = accounts().filter((k) => k.source !== TOKEN_SOURCE)
    } catch {
      // A locked or slow Keychain: the logins already read stay in use.
      log("door_logins_unreadable")
    }
    return find()
  }

  /** Go on with a login that another process stored; never make a new one. */
  function adopt(a: ClaudeAccount): ClaudeCredentials | null {
    const stored = accounts().find((k) => k.source === a.source)?.credentials
    return stored &&
      stored.accessToken !== a.credentials.accessToken &&
      stored.expiresAt > now() + RENEW_BEFORE_MS
      ? stored
      : null
  }

  if (runEnds !== undefined) {
    const enabled = Object.values(atStart).filter((p) => p.enabled)
    const list = lent()
    // Worded without the account or the time: the message goes to a log.
    if (enabled.length === 0 || list.length < enabled.length) {
      throw new Error("door: a lent login was not found")
    }
    if (list.some((a) => a.credentials.expiresAt < runEnds + RUN_MARGIN_MS)) {
      throw new Error(
        "door: a lent login ends before this run would; renew it, or set a shorter door.runMinutes",
      )
    }
  }

  /**
   * The account's access token, renewed when it is about to end or when it is
   * the one Claude `refused`. Another call may have renewed that one already.
   */
  function login(a: Lent, refused?: string): string | null {
    const held = a.credentials.accessToken
    if (held === refused) {
      // Another call has just tried to renew it.
      if (isDown(a)) return null
    } else if (a.credentials.expiresAt > now() + RENEW_BEFORE_MS) {
      return a.credentials.accessToken
    }
    let got: ClaudeCredentials | "busy" | null = null
    try {
      got =
        runEnds === undefined
          ? renew(
              a,
              held === refused ? Number.POSITIVE_INFINITY : RENEW_BEFORE_MS,
            )
          : adopt(a)
    } catch {
      // An unreadable source is a login that does not work now.
    }
    if (got && got !== "busy") {
      a.credentials = got
      return got.accessToken
    }
    // Busy: another process is renewing it and will be done long before this.
    loginDown.set(a.source, now() + (got === "busy" ? 30_000 : LOGIN_DOWN_MS))
    log("door_login_down", { account: a.id, busy: got === "busy" })
    return null
  }

  const isDown = (a: Lent): boolean => (loginDown.get(a.source) ?? 0) > now()

  let probing: Promise<unknown> | undefined
  /** Read the use of accounts whose reading is missing, old or overtaken. */
  async function readUse(list: Lent[]): Promise<void> {
    const cache = readQuotaCache()
    const due = list.filter((a) => {
      const q = currentReading(a.source, cache, nowS(), PROBE_AGE_S)
      return !isDown(a) && (!q || q.loginExpired)
    })
    if (due.length === 0) return
    probing ??= refreshQuotas(
      probeTargets(due, (a) => (login(a) ? a.credentials : null), now()),
      {
        now: nowS,
        maxAgeSeconds: PROBE_AGE_S,
        fetchImpl: ((url: string, init?: RequestInit) =>
          fetchImpl(new URL(new URL(url).pathname, upstream), {
            ...init,
            signal: AbortSignal.timeout(10_000),
          })) as typeof fetch,
      },
    ).finally(() => {
      probing = undefined
    })
    await probing
  }

  type Pick = { account: Lent; booking?: Booking }

  /** The account for one call, or why there is none. */
  function choose(
    job: Job,
    list: Lent[],
    model: string,
    worst: number | undefined,
    tried: ReadonlySet<string>,
  ): Pick | { until?: number; login: boolean } {
    const cfg = getConfig()
    const cache = readQuotaCache()
    const free: Array<{ a: Lent; load: number }> = []
    const paid: Array<{ a: Lent; load: number; until?: number }> = []
    const waits: number[] = []
    for (const a of list) {
      if (isDown(a)) continue
      const held = ejectedUntil(a.source, now())
      if (held !== undefined) {
        waits.push(Math.ceil(held / 1000))
        continue
      }
      const v = judge(a, a.policy, cache, cfg, model, nowS())
      if (v.use === "no") {
        if (v.why !== "login") {
          waits.push(
            (v.why === "limit" ? v.until : undefined) ??
              nowS() + UNKNOWN_WAIT_S,
          )
        }
      } else if (tried.has(a.source)) {
        waits.push(nowS() + 60)
      } else {
        if (v.use === "free") free.push({ a, load: v.load })
        else paid.push({ a, load: v.load, until: v.until })
      }
    }
    const order = (x: { a: Lent; load: number }): number =>
      x.a.source === job.source ? -1 : x.load
    const byOrder = (
      x: { a: Lent; load: number },
      y: { a: Lent; load: number },
    ): number => order(x) - order(y)
    const first = free.sort(byOrder)[0]
    if (first) return { account: first.a }
    for (const { a, until } of paid.sort(byOrder)) {
      const booking =
        worst === undefined
          ? undefined
          : bookExtra(a.id, worst, a.policy.paidExtraDailyMaxUsd, now())
      if (booking) return { account: a, booking }
      // A new day brings a new maximum, unless the window is back before.
      waits.push(Math.min(until ?? Infinity, nextDayS(now())))
    }
    return waits.length > 0
      ? { until: Math.max(nowS() + 1, Math.min(...waits)), login: false }
      : { login: true }
  }

  async function serve(
    job: Job,
    path: string,
    req: IncomingMessage,
    res: ServerResponse,
    abort: AbortController,
  ): Promise<void> {
    const raw = await readBody(req, maxBodyBytes)
    if (raw === null) {
      return refuse(res, 413, "request_too_large", "the request is too large")
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return refuse(res, 400, "invalid_request_error", "the body is not JSON")
    }
    const model = parsed?.model
    if (typeof model !== "string" || !allows(job.models, model)) {
      return refuse(
        res,
        403,
        "permission_error",
        "this job may not use that model",
      )
    }
    const part = refusedPart(parsed, job.models)
    if (part !== undefined) {
      return refuse(
        res,
        403,
        "permission_error",
        `this job may not send ${part}`,
      )
    }
    const isMessage = path === MESSAGES
    const prepared = prepareBody(raw, parsed, {
      volatileSystemPrefixes: getConfig().volatileSystemPrefixes,
    })
    // What was checked is what is sent: a repeated key would differ in `raw`.
    const body =
      prepared.body === raw ? JSON.stringify(parsed) : String(prepared.body)
    const sent = JSON.parse(body) as Record<string, unknown>
    const bytes = Buffer.byteLength(body)
    // Priced as sent, with what preparing it added. A token count is free.
    const worst = isMessage ? worstUsd(sent, bytes) : 0
    // A token is at least one byte of text; what media holds only Claude knows.
    let fits = !isMessage || (bytes <= MAX_FREE_PROMPT && !hasMedia(sent))

    const isOver = () => runEnds !== undefined && now() >= runEnds
    const refuseOver = () =>
      refuse(
        res,
        403,
        "permission_error",
        "the time set for this run is over",
        { "x-door-login": "past the time set for this run" },
      )
    // Before reading the use, which sends a login too.
    if (isOver()) return refuseOver()
    const list = lent()
    await readUse(list)

    const tried = new Set<string>()
    const renewed = new Set<string>()
    // Per call: one job's refused beta must not change another job's request.
    const excluded = new Set<string>()
    let again: Pick | undefined
    for (;;) {
      if (abort.signal.aborted) return
      // Time may have passed since the last answer.
      if (isOver()) {
        if (again?.booking) settleExtra(again.booking, 0)
        return refuseOver()
      }
      const pick = again ?? choose(job, list, model, worst, tried)
      again = undefined
      if (!("account" in pick)) {
        if (pick.login) {
          return refuse(
            res,
            403,
            "permission_error",
            "no account lent to jobs has a working login",
            { "x-door-login": list.length > 0 ? "refused" : "missing" },
          )
        }
        const until = pick.until ?? nowS() + UNKNOWN_WAIT_S
        log("door_wait", { job: job.name, until })
        return refuse(
          res,
          429,
          "rate_limit_error",
          `every account is at its limit; wait until ${new Date(until * 1000).toISOString()}`,
          {
            "x-door-wait-until": String(until),
            "retry-after": String(Math.max(1, until - nowS())),
          },
        )
      }
      const { account, booking } = pick
      // Counting is free, and comes before a call that no booking covers.
      const counting = !fits && !booking
      // What a link holds may change between the count and the call.
      if (counting && hasLinkedMedia(sent)) {
        return refuse(
          res,
          400,
          "invalid_request_error",
          "media must be inline, not given by URL or file id",
        )
      }
      const token = login(account)
      if (!token) {
        if (booking) settleExtra(booking, 0)
        continue
      }

      // Nothing of the job's own headers goes out but the betas it may use.
      const betas = String(req.headers["anthropic-beta"] ?? "")
        .split(",")
        .map((b) => b.trim())
        .filter(
          (b) =>
            BETAS.has(b) && !excluded.has(b) && (b !== PAID_BETA || booking),
        )
      const headers = {
        accept: "application/json",
        "content-type": "application/json",
        "anthropic-beta": betas.join(","),
      }
      const startedAt = now()
      let idle: ReturnType<typeof setTimeout> | undefined
      const heard = (): void => {
        clearTimeout(idle)
        idle = setTimeout(() => abort.abort(), idleMs)
      }
      heard()
      try {
        const target = new URL(counting ? COUNT_TOKENS : path, upstream)
        target.searchParams.set("beta", "true")
        // The login goes to Claude and nowhere else, whatever the job wrote.
        if (target.origin !== new URL(upstream).origin) {
          throw new Error("door: a call to another host")
        }
        const response = await fetchWithRetry(
          target,
          {
            method: "POST",
            body: counting ? countBody(sent) : body,
            signal: abort.signal,
            // A redirect would carry the login somewhere else.
            redirect: "error",
            headers: buildRequestHeaders(
              target,
              { headers },
              token,
              model,
              excluded,
            ),
          },
          3,
          fetchImpl,
        )
        heard()
        const quota = parseQuotaHeaders(response.headers, nowS())
        if (quota) writeQuotaForAccount(account.source, quota)

        if (!response.ok) {
          // Claude refused the call, so it cost nothing.
          if (booking) settleExtra(booking, 0)
          const text = scrub(await response.text(), account, token).slice(
            0,
            64 << 10,
          )
          log("door_refused", {
            job: job.name,
            account: account.id,
            status: response.status,
          })
          record(job, account, model, response.status, startedAt, null)
          if (response.status === 401) {
            if (!renewed.has(account.source)) {
              renewed.add(account.source)
              if (login(account, token)) continue
            } else if (account.credentials.accessToken === token) {
              loginDown.set(account.source, now() + LOGIN_DOWN_MS)
            }
            continue
          }
          if (response.status === 403) {
            loginDown.set(account.source, now() + LOGIN_DOWN_MS)
            continue
          }
          if (
            (response.status === 400 || response.status === 429) &&
            isLongContextError(text)
          ) {
            const beta = LONG_CONTEXT_BETAS.find((b) => !excluded.has(b))
            if (beta) {
              excluded.add(beta)
              continue
            }
          } else if (response.status === 429) {
            tried.add(account.source)
            const after = Number.parseInt(
              response.headers.get("retry-after") ?? "",
              10,
            )
            eject(
              account.source,
              getConfig(),
              now(),
              Number.isFinite(after) ? after * 1000 : undefined,
            )
            continue
          }
          res.writeHead(response.status, kept(response, account, token))
          res.end(text)
          return
        }

        clearEjection(account.source)
        job.source = account.source
        if (counting) {
          const count = (await response.json()) as { input_tokens?: unknown }
          const tokens = count.input_tokens
          if (!(typeof tokens === "number" && tokens <= MAX_FREE_PROMPT)) {
            // Worded as Claude words it, so that the agent shortens its history.
            return refuse(
              res,
              400,
              "invalid_request_error",
              `prompt is too long: more than ${MAX_FREE_PROMPT} tokens may need paid extra`,
            )
          }
          fits = true
          again = pick
          continue
        }
        await answer(job, account, model, response, res, {
          token,
          isMessage,
          booking,
          startedAt,
          signal: abort.signal,
          heard,
        })
        return
      } finally {
        clearTimeout(idle)
      }
    }
  }

  /** Pass a good answer on as it arrives, and account for it at its end. */
  async function answer(
    job: Job,
    account: Lent,
    model: string,
    response: Response,
    res: ServerResponse,
    o: {
      token: string
      isMessage: boolean
      booking?: Booking
      startedAt: number
      signal: AbortSignal
      heard: () => void
    },
  ): Promise<void> {
    let usage: UsageTokens | null = null
    let whole = false
    try {
      const sse = (response.headers.get("content-type") ?? "").startsWith(
        "text/event-stream",
      )
      let out = response
      if (o.isMessage && sse) {
        out = transformResponseStream(
          teeUsage(response, (u) => {
            usage = u
          }),
        )
      } else if (o.isMessage) {
        const text = await response.text()
        usage = parseNonStreamUsage(text)
        whole = true
        out = transformResponseStream(
          new Response(text, {
            status: response.status,
            headers: response.headers,
          }),
        )
      }
      res.writeHead(response.status, kept(response, account, o.token))
      res.flushHeaders()
      const source = out.body
      if (!source) {
        res.end()
        return
      }
      let tail = ""
      await pipeline(
        async function* () {
          for await (const chunk of source) {
            o.heard()
            if (sse) {
              tail = (tail + Buffer.from(chunk).toString("latin1")).slice(-512)
            }
            yield chunk
          }
        },
        res,
        { signal: o.signal },
      )
      // A stream can end early without an error; only its last event proves it.
      if (sse) whole = /"type":\s*"message_stop"/.test(tail)
    } finally {
      const cost = whole && usage ? costUsd(model, usage) : undefined
      if (o.booking && cost !== undefined) settleExtra(o.booking, cost)
      if (o.isMessage) {
        record(job, account, model, response.status, o.startedAt, usage)
      }
    }
  }

  function record(
    job: Job,
    account: Lent,
    model: string,
    status: number,
    startedAt: number,
    usage: UsageTokens | null,
  ): void {
    recordRequest({
      account: account.id,
      session: `door:${job.name}`,
      model,
      status,
      duration_ms: now() - startedAt,
      steps: ["door", `status:${status}`],
      ...usage,
    })
  }

  async function handle(
    job: Job,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (req.headers.host !== job.host) {
      return refuse(res, 421, "permission_error", "foreign Host")
    }
    if (req.headers.origin !== undefined) {
      return refuse(res, 403, "permission_error", "a request with an Origin")
    }
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1]
    const key = req.headers["x-api-key"]
    const given = typeof key === "string" ? key : (bearer ?? "")
    if (
      !timingSafeEqual(hash(given), job.passHash) ||
      now() >= job.expiresAt ||
      jobs.get(job.name) !== job
    ) {
      return refuse(res, 401, "authentication_error", "the pass is not valid")
    }
    // Compared as written: a parser would find a path in another host's address.
    const path = PATHS.find(
      (p) => req.url === p || req.url === `${p}?beta=true`,
    )
    if (req.method !== "POST" || path === undefined) {
      return refuse(res, 404, "not_found_error", "only model calls are served")
    }
    if (job.calls.size >= maxCallsPerJob) {
      return refuse(res, 429, "rate_limit_error", "too many calls at once", {
        "retry-after": "2",
      })
    }
    const abort = new AbortController()
    job.calls.add(abort)
    res.on("close", () => {
      if (!res.writableFinished) abort.abort()
    })
    try {
      await serve(job, path, req, res, abort)
    } catch {
      // The error may quote the request, so neither the job nor the log gets it.
      log("door_call_failed", { job: job.name, aborted: abort.signal.aborted })
      if (res.headersSent) {
        res.destroy()
      } else {
        res.writeHead(502, { "content-type": "application/json" })
        res.end(
          '{"type":"error","error":{"type":"api_error","message":"door: the call failed"}}',
        )
      }
    } finally {
      job.calls.delete(abort)
    }
  }

  async function close(name: string): Promise<void> {
    const job = jobs.get(name)
    if (!job) return
    jobs.delete(name)
    clearTimeout(job.expiry)
    for (const c of job.calls) c.abort()
    await new Promise<void>((done) => {
      job.server.close(() => done())
      job.server.closeAllConnections()
    })
    log("door_job_closed", { job: name })
  }

  /** End the job when its pass does, with the calls under way. */
  function closeAtExpiry(job: Job): void {
    clearTimeout(job.expiry)
    job.expiry = setTimeout(
      () => {
        if (now() >= job.expiresAt) void close(job.name)
        else closeAtExpiry(job)
      },
      Math.max(1, job.expiresAt - now()),
    )
    job.expiry.unref()
  }

  return {
    async open({ job: name, models, ttlSeconds = TTL_S }) {
      if (typeof name !== "string" || !/^[\x21-\x7e]{1,200}$/.test(name)) {
        throw new Error("door: a job needs a name without spaces")
      }
      if (
        !Array.isArray(models) ||
        models.length === 0 ||
        !models.every((m) => typeof m === "string" && /^[\w.-]+\*?$/.test(m))
      ) {
        throw new Error("door: a job needs the models it may use")
      }
      if (!(ttlSeconds > 0 && ttlSeconds <= MAX_TTL_S)) {
        throw new Error("door: a pass lasts at most a day")
      }
      const pass = `door-${randomBytes(32).toString("base64url")}`
      const expiresAt = now() + ttlSeconds * 1000
      const grant = { models: [...models], passHash: hash(pass), expiresAt }
      let job = jobs.get(name)
      if (job) {
        Object.assign(job, grant)
      } else {
        const server = createServer()
        job = {
          name,
          ...grant,
          server,
          host: "",
          calls: new Set<AbortController>(),
        }
        const opened = job
        jobs.set(name, opened)
        server.on("request", (req, res) => void handle(opened, req, res))
        try {
          await new Promise<void>((done, fail) => {
            server.once("error", fail)
            server.listen(0, "127.0.0.1", done)
          })
        } catch (err) {
          jobs.delete(name)
          throw err
        }
        opened.host = `127.0.0.1:${(server.address() as AddressInfo).port}`
        log("door_job_opened", { job: name })
      }
      closeAtExpiry(job)
      return { baseURL: `http://${job.host}/v1`, pass, expiresAt }
    },
    close,
    async closeAll() {
      await Promise.all([...jobs.keys()].map(close))
    },
  }
}

/** What Claude counts of a request. */
const countBody = (b: Record<string, unknown>): string =>
  JSON.stringify({
    model: b.model,
    system: b.system,
    messages: b.messages,
    tools: b.tools,
    tool_choice: b.tool_choice,
    thinking: b.thinking,
  })

/** `token` is the one sent: another call may have renewed the account's since. */
const scrub = (text: string, a: ClaudeAccount, token: string): string =>
  [token, a.credentials.accessToken, a.credentials.refreshToken]
    .filter(Boolean)
    .reduce((t, secret) => t.replaceAll(secret, "[removed]"), text)

function kept(
  response: Response,
  a: ClaudeAccount,
  token: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of KEEP_RESPONSE) {
    const v = response.headers.get(k)
    if (v !== null) out[k] = scrub(v, a, token)
  }
  return out
}
