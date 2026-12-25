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
import {
  buildRequestHeaders,
  buildRequestUrl,
  fetchWithRetry,
} from "../request.ts"
import { transformResponseStream } from "../transforms.ts"
import {
  bookExtra,
  nextDayS,
  settleExtra,
  worstUsd,
  type Booking,
} from "./extra.ts"
import {
  currentReading,
  judge,
  parseDoorPolicy,
  type AccountPolicy,
} from "./policy.ts"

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
  server: Server
  host: string
  calls: Set<AbortController>
  /** The account that served last: moving off it loses the prompt cache. */
  source?: string
}

type Lent = ClaudeAccount & { id: string; policy: AccountPolicy }

const PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"])
const TTL_S = 2 * 60 * 60
const MAX_TTL_S = 24 * 60 * 60
/** A login refused by Claude is not tried again before this. */
const LOGIN_DOWN_MS = 5 * 60_000
/** How soon an account with no usable reading is worth asking about again. */
const UNKNOWN_WAIT_S = 5 * 60
const PROBE_AGE_S = 10 * 60
const RENEW_BEFORE_MS = 60_000
/** Paid for apart from the allowance on some accounts. */
const PAID_BETA = "context-1m-2025-08-07"

/** They belong to one hop, to the pass, or are set by the door. */
const DROP_REQUEST =
  /^(host|connection|keep-alive|te|trailer|upgrade|transfer-encoding|content-length|accept-encoding|content-encoding|expect|x-api-key|authorization|cookie|origin|referer|forwarded|via|proxy-.*|x-forwarded-.*|x-door-.*)$/
/** Everything else, such as the organisation or its limits, is not the job's. */
const KEEP_RESPONSE = ["content-type", "request-id", "retry-after"]

const hash = (s: string): Buffer => createHash("sha256").update(s).digest()

const allows = (models: string[], model: string): boolean =>
  models.some((m) =>
    m.endsWith("*") ? model.startsWith(m.slice(0, -1)) : m === model,
  )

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
  const nowS = (): number => Math.floor(now() / 1000)
  const jobs = new Map<string, Job>()
  const loginDown = new Map<string, number>()

  // A policy that cannot be read stops the start, not the first job.
  parseDoorPolicy(getConfig().door)

  let known: ClaudeAccount[] = []
  let readAt = Number.NEGATIVE_INFINITY
  /** The accounts lent to jobs. Logins are read again only when one is missing. */
  function lent(): Lent[] {
    const policy = Object.entries(parseDoorPolicy(getConfig().door)).filter(
      ([, p]) => p.enabled,
    )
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
      known = accounts()
    } catch {
      // A locked or slow Keychain: the logins already read stay in use.
      log("door_logins_unreadable")
    }
    return find()
  }

  /** The account's access token, renewed when it is about to end. */
  function login(a: Lent, refused = false): string | null {
    if (!refused && a.credentials.expiresAt > now() + RENEW_BEFORE_MS) {
      return a.credentials.accessToken
    }
    let got: ClaudeCredentials | "busy" | null = null
    try {
      got = renew(a, refused ? Number.POSITIVE_INFINITY : RENEW_BEFORE_MS)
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
    const url = new URL(req.url ?? "/", upstream)
    const isMessage = url.pathname === "/v1/messages"
    const prepared = prepareBody(raw, parsed, {
      volatileSystemPrefixes: getConfig().volatileSystemPrefixes,
    })
    // What was checked is what is sent: a repeated key would differ in `raw`.
    const body =
      prepared.body === raw ? JSON.stringify(parsed) : String(prepared.body)
    // Priced as sent, with what preparing it added. A token count is free.
    const worst = isMessage
      ? worstUsd(
          JSON.parse(body) as Record<string, unknown>,
          Buffer.byteLength(body),
        )
      : 0

    const list = lent()
    await readUse(list)

    const tried = new Set<string>()
    const renewed = new Set<string>()
    // Per call: one job's refused beta must not change another job's request.
    const excluded = new Set<string>()
    let again: Pick | undefined
    for (;;) {
      if (abort.signal.aborted) return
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
      const token = login(account)
      if (!token) {
        if (booking) settleExtra(booking, 0)
        continue
      }

      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined && !DROP_REQUEST.test(k)) {
          headers.set(k, Array.isArray(v) ? v.join(", ") : v)
        }
      }
      const drop = (b: string): boolean =>
        excluded.has(b) || (b === PAID_BETA && !booking)
      headers.set(
        "anthropic-beta",
        (headers.get("anthropic-beta") ?? "")
          .split(",")
          .map((b) => b.trim())
          .filter((b) => b && !drop(b))
          .join(","),
      )
      const startedAt = now()
      let idle: ReturnType<typeof setTimeout> | undefined
      const heard = (): void => {
        clearTimeout(idle)
        idle = setTimeout(() => abort.abort(), idleMs)
      }
      heard()
      try {
        const target = buildRequestUrl(url)
        const response = await fetchWithRetry(
          target,
          {
            method: "POST",
            body,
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
          const text = (await response.text()).slice(0, 64 << 10)
          log("door_refused", {
            job: job.name,
            account: account.id,
            status: response.status,
          })
          record(job, account, model, response.status, startedAt, null)
          if (response.status === 401) {
            if (!renewed.has(account.source)) {
              renewed.add(account.source)
              if (login(account, true)) continue
            } else {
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
          res.writeHead(response.status, kept(response, account))
          res.end(scrub(text, account))
          return
        }

        clearEjection(account.source)
        job.source = account.source
        await answer(job, account, model, response, res, {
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
      res.writeHead(response.status, kept(response, account))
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
    const path = new URL(req.url ?? "/", "http://door").pathname
    if (req.method !== "POST" || !PATHS.has(path)) {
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
      await serve(job, req, res, abort)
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
    for (const c of job.calls) c.abort()
    await new Promise<void>((done) => {
      job.server.close(() => done())
      job.server.closeAllConnections()
    })
    log("door_job_closed", { job: name })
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
      for (const j of jobs.values()) {
        if (j.name !== name && now() >= j.expiresAt && j.calls.size === 0) {
          await close(j.name)
        }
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
      return { baseURL: `http://${job.host}/v1`, pass, expiresAt }
    },
    close,
    async closeAll() {
      await Promise.all([...jobs.keys()].map(close))
    },
  }
}

const scrub = (text: string, a: ClaudeAccount): string =>
  [a.credentials.accessToken, a.credentials.refreshToken]
    .filter(Boolean)
    .reduce((t, secret) => t.replaceAll(secret, "[removed]"), text)

function kept(response: Response, a: ClaudeAccount): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of KEEP_RESPONSE) {
    const v = response.headers.get(k)
    if (v !== null) out[k] = scrub(v, a)
  }
  return out
}
