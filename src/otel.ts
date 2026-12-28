/**
 * OpenTelemetry spans for model requests and tool calls, sent as OTLP/HTTP JSON.
 *
 * Off unless `otel.endpoint` is set. Every span of a session shares one trace id,
 * derived from the session id, so a trace viewer shows a session as one trace.
 * Spans carry names, timings, sizes and token counts: never tool arguments, tool
 * output or message text, which can hold secrets.
 */
import { createHash, randomBytes } from "node:crypto"
import { readFileSync, statSync } from "node:fs"

import { priceOf } from "./prices.ts"
import type { Spool } from "./spool.ts"

export type OtelConfig = {
  /** OTLP/HTTP base URL, e.g. http://localhost:4318. Empty turns tracing off. */
  endpoint: string
  headers?: Record<string, string>
  /** A 0600 file of `k=v,k2=v2` pairs (the OTEL_EXPORTER_OTLP_HEADERS format); wins over `headers`. */
  headersFile?: string
  /** Put the session title (derived from the first prompt) on spans. Off by default. */
  includeSessionTitle?: boolean
  /** Root session id to lane name: puts `opencode.lane` on metrics, "other" for a session not listed. */
  lanes?: Record<string, string>
  /** Replaces "opencode" in every service.name, so two installs on one collector can be told apart. */
  serviceName?: string
  /** Put the error text of a failed tool call on its span. Off by default: only the kind is sent. */
  errorText?: boolean
}

/**
 * The headers in `path`, or why they were refused. A problem names the file and the fault,
 * never a value: it is shown in the status tool.
 */
export function readHeadersFile(path: string): {
  headers?: Record<string, string>
  problem?: string
} {
  try {
    if (statSync(path).mode & 0o077)
      return {
        problem: `${path} is readable by group or others; chmod 600 it`,
      }
    const headers: Record<string, string> = {}
    const pairs = readFileSync(path, "utf8").split(/[,\n]/)
    for (const [i, pair] of pairs.entries()) {
      if (!pair.trim()) continue
      const at = pair.indexOf("=")
      const key = pair.slice(0, at).trim()
      if (!/^[\w!#$%&'*+.^`|~-]+$/.test(key))
        return { problem: `${path}: malformed pair ${i + 1}` }
      try {
        headers[key] = decodeURIComponent(pair.slice(at + 1).trim())
      } catch {
        return { problem: `${path}: malformed pair ${i + 1}` }
      }
    }
    return { headers }
  } catch (e) {
    return {
      problem: `${path}: ${(e as NodeJS.ErrnoException).code ?? "unreadable"}`,
    }
  }
}

/** Literal headers merged with the file's, or undefined when the file is refused (send nothing). */
export function resolveHeaders(
  c: OtelConfig,
): Record<string, string> | undefined {
  if (!c.headersFile) return { ...c.headers }
  const f = readHeadersFile(c.headersFile)
  return f.headers ? { ...c.headers, ...f.headers } : undefined
}

export type Attr = string | number | boolean | undefined

export type Span = {
  name: string
  session?: string
  /** service.name for this span; defaults to "opencode". */
  service?: string
  spanId?: string
  parentId?: string
  /** Session whose id seeds the trace id: the root of a subagent tree. */
  traceSession?: string
  start: number
  end: number
  attrs: Record<string, Attr>
  error?: string
}

const MAX_QUEUE = 2000

/** The trace and span a job (the factory, a script) hands its children in $TRACEPARENT. */
export function parseTraceparent(
  v: string | undefined,
): { traceId: string; spanId: string } | undefined {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(v ?? "")
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined
  return { traceId: m[1]!, spanId: m[2]! }
}

export const traceIdFor = (session: string | undefined): string =>
  session
    ? createHash("sha256").update(session).digest("hex").slice(0, 32)
    : randomBytes(16).toString("hex")

const value = (v: Exclude<Attr, undefined>) =>
  typeof v === "string"
    ? { stringValue: v }
    : typeof v === "boolean"
      ? { boolValue: v }
      : Number.isInteger(v)
        ? { intValue: String(v) }
        : { doubleValue: v }

const nanos = (ms: number) => `${Math.round(ms)}000000`

/** `s`, a service this plugin names itself, under the install's own name; unchanged without one. */
const serviceFor = (s: string | undefined, own: string | undefined): string => {
  const name = s ?? "opencode"
  if (!own) return name
  return name === "opencode" || name.startsWith("opencode/")
    ? own + name.slice("opencode".length)
    : `${own}/${name}`
}

/** What a failed call says when its text must stay here: the first kind that matches, else "error". */
const ERROR_KINDS: readonly [RegExp, string][] = [
  [/time[d-]?[ -]?out/i, "timeout"],
  [/refused|denied|forbidden|rejected|not allowed|EACCES|EPERM/i, "refused"],
  [/abort|cancel/i, "aborted"],
  [/ENOENT|not found|no such/i, "not_found"],
]

/**
 * The status message of a failed tool call. An error can quote a command, a path or file content, so
 * only a word from the closed list above, or the exit code, goes out unless `otel.errorText` is true.
 */
export function spanError(e: unknown, text: boolean | undefined): string {
  const s = String(e)
  if (text === true) return s.slice(0, 120)
  const exit = /\bexit(?:ed with)?(?: code| status)?:? (\d{1,3})\b/i.exec(s)
  if (exit) return `exit ${exit[1]}`
  return ERROR_KINDS.find(([re]) => re.test(s))?.[1] ?? "error"
}

/**
 * Resource attributes of everything this process sends: the service name plus the pairs of
 * $OTEL_RESOURCE_ATTRIBUTES (`host.name=mac,agent.role=interactive`, values percent-encoded), so a
 * collector can tell sources apart. As the OpenTelemetry spec asks, a malformed value is ignored
 * as a whole. `service.name` in it is ignored: the config sets that one.
 */
export function resourceAttributes(
  serviceName: string,
  env: string | undefined = process.env.OTEL_RESOURCE_ATTRIBUTES,
): { key: string; value: { stringValue: string } }[] {
  const attrs = new Map<string, string>()
  try {
    for (const pair of (env ?? "").split(",")) {
      if (!pair.trim()) continue
      const at = pair.indexOf("=")
      const key = decodeURIComponent(pair.slice(0, Math.max(at, 0)).trim())
      if (!key) throw new Error("no key")
      attrs.set(key, decodeURIComponent(pair.slice(at + 1).trim()))
    }
  } catch {
    attrs.clear()
  }
  attrs.delete("service.name")
  return [["service.name", serviceName], ...attrs].map(
    ([key, stringValue]) => ({
      key,
      value: { stringValue },
    }),
  )
}

/**
 * The OTLP/JSON body for a batch of spans, one resource per service. With a valid
 * $TRACEPARENT every span joins that trace and a span with no parent hangs under its span.
 */
export function encode(
  spans: readonly Span[],
  serviceName?: string,
  traceparent: string | undefined = process.env.TRACEPARENT,
): object {
  const job = parseTraceparent(traceparent)
  const byService = new Map<string, Span[]>()
  for (const s of spans) {
    const k = serviceFor(s.service, serviceName)
    byService.set(k, [...(byService.get(k) ?? []), s])
  }
  return {
    resourceSpans: [...byService].map(([name, group]) => ({
      resource: {
        attributes: resourceAttributes(name),
      },
      scopeSpans: [
        {
          scope: { name: "opencode-claude-accounts" },
          spans: group.map((s) => ({
            traceId: job?.traceId ?? traceIdFor(s.traceSession ?? s.session),
            spanId: s.spanId ?? newSpanId(),
            ...(s.parentId || job
              ? { parentSpanId: s.parentId ?? job?.spanId }
              : {}),
            name: s.name,
            kind: 3,
            startTimeUnixNano: nanos(s.start),
            endTimeUnixNano: nanos(Math.max(s.end, s.start)),
            attributes: Object.entries({ "session.id": s.session, ...s.attrs })
              .filter(([, v]) => v !== undefined && v !== "")
              .map(([key, v]) => ({
                key,
                value: value(v as Exclude<Attr, undefined>),
              })),
            status: s.error ? { code: 2, message: s.error } : { code: 1 },
          })),
        },
      ],
    })),
  }
}

export const newSpanId = (): string => randomBytes(8).toString("hex")

const retryable = (r: unknown): boolean => {
  const s = (r as { status?: number } | undefined)?.status
  return s !== undefined && (s >= 500 || s === 429)
}

/**
 * Buffers spans and posts them every few seconds. A post that fails (no connection, 5xx, 429) goes to
 * the spool, if there is one, and is replayed in order before the next batch; without a spool it is dropped.
 */
export class Exporter<T = Span> {
  private queue: T[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private config: () => OtelConfig | undefined
  private post: (url: string, init: RequestInit) => Promise<unknown>
  private everyMs: number
  private spool: Spool | undefined
  private path: string
  private encode: (batch: T[], c: OtelConfig) => object

  constructor(
    config: () => OtelConfig | undefined,
    post: (url: string, init: RequestInit) => Promise<unknown> = fetch,
    everyMs = 2000,
    spool?: Spool,
    /** Where and how to post: traces by default, `/v1/metrics` for the metrics exporter. */
    kind: { path: string; encode: (batch: T[], c: OtelConfig) => object } = {
      path: "/v1/traces",
      encode: (b, c) => encode(b as Span[], c.serviceName),
    },
  ) {
    this.path = kind.path
    this.encode = kind.encode
    this.config = config
    this.post = post
    this.everyMs = everyMs
    this.spool = spool
    // A short run (`opencode run`) exits before the timer fires; send what is left.
    process.once?.("beforeExit", () => void this.flush())
  }

  add(span: T): void {
    if (!this.config()?.endpoint) return
    if (this.queue.length >= MAX_QUEUE) this.queue.shift()
    this.queue.push(span)
    if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.everyMs)
      ;(this.timer as { unref?: () => void }).unref?.()
    }
  }

  /** True when the collector took the body; false when it should be tried again later. */
  private async send(c: OtelConfig, body: string): Promise<boolean> {
    // A refused headers file sends nothing; the batch waits in the spool for a fixed file.
    const headers = resolveHeaders(c)
    if (!headers) return false
    try {
      const r = await this.post(
        `${c.endpoint.replace(/\/+$/, "")}${this.path}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
          signal: AbortSignal.timeout(5000),
        },
      )
      return !retryable(r)
    } catch {
      return false
    }
  }

  async flush(): Promise<void> {
    this.timer = undefined
    const c = this.config()
    const batch = this.queue.splice(0)
    if (!c?.endpoint || !batch.length) return
    const body = JSON.stringify(this.encode(batch, c))
    const spool = this.spool
    if (!spool) {
      await this.send(c, body)
      return
    }
    // A missing collector must never slow or break a session: the spool is the only cost.
    const old = spool.read()
    let sent = 0
    while (sent < old.length) {
      const line =
        c.errorText === true ? old[sent]! : withoutErrorText(old[sent]!)
      if (!(await this.send(c, line))) break
      sent++
    }
    if (sent) spool.consume(sent)
    if (sent < old.length || !(await this.send(c, body))) spool.append(body)
  }
}

/** A batch spooled before error text was off by default can still carry it. */
function withoutErrorText(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), (key, value) =>
      key === "status" && value?.message ? { code: value.code } : value,
    )
  } catch {
    return body
  }
}

export type UsageTokens = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
}

/** The GenAI-contract attributes of a model call span (switchboard catalogue, genai.model_call). */
export function modelCallAttrs(a: {
  model: string
  session?: string
  usage?: UsageTokens | null
  cost?: number
}): Record<string, Attr> {
  return {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "anthropic",
    "gen_ai.request.model": a.model,
    "gen_ai.conversation.id": a.session,
    "gen_ai.usage.input_tokens": a.usage?.input,
    "gen_ai.usage.output_tokens": a.usage?.output,
    "gen_ai.usage.cache_read.input_tokens": a.usage?.cacheRead,
    "gen_ai.usage.cache_write.input_tokens": a.usage
      ? a.usage.cacheWrite + a.usage.cacheWrite1h
      : undefined,
    "agent.cost.usd": a.cost,
  }
}

/**
 * The session attributes every chat and tool span carries. The title is derived from the
 * first prompt, so it is left out unless `otel.includeSessionTitle` asks for it.
 */
export function sessionAttrs(
  m: { title?: string; parent?: string; agent?: string } | undefined,
  includeTitle = false,
): Record<string, Attr> {
  return {
    "opencode.session.title": includeTitle ? m?.title : undefined,
    "opencode.session.parent": m?.parent,
    "opencode.agent": m?.agent,
  }
}

/** The GenAI-contract attributes of a tool call span (genai.tool_call). */
export function toolCallAttrs(a: {
  tool: string
  callID: string
  session?: string
}): Record<string, Attr> {
  return {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": a.tool,
    "gen_ai.tool.call.id": a.callID,
    "gen_ai.conversation.id": a.session,
  }
}

type Call = {
  at: number
  spanId: string
  parentId?: string
  session: string
  task: boolean
}

/**
 * What links spans into one tree per session family: the chat span that asked for
 * a tool is the tool's parent, and a subagent's chat spans hang under the parent
 * session's open task call, in the root session's trace.
 */
export class SessionTracer {
  readonly meta = new Map<
    string,
    { title?: string; parent?: string; agent?: string }
  >()
  private lastChat = new Map<string, string>()
  private lastRead = new Map<string, number>()
  private calls = new Map<string, Call>()

  info(id: string): { title?: string; parent?: string; agent?: string } {
    let m = this.meta.get(id)
    if (!m) this.meta.set(id, (m = {}))
    return m
  }

  /** The top of this session's parent chain. */
  root(id: string): string {
    let cur = id
    for (let i = 0; i < 10; i++) {
      const p = this.meta.get(cur)?.parent
      if (!p) break
      cur = p
    }
    return cur
  }

  service(id: string | undefined, agent?: string): string {
    const a = agent ?? (id ? this.meta.get(id)?.agent : undefined)
    return a ? `opencode/${a}` : "opencode"
  }

  /** A new chat span of this session: its id, and the span it hangs under. */
  chat(id: string): { spanId: string; parentId?: string } {
    const spanId = newSpanId()
    this.lastChat.set(id, spanId)
    const parent = this.meta.get(id)?.parent
    let parentId: string | undefined
    if (parent) {
      for (const c of this.calls.values())
        if (c.session === parent && c.task) parentId = c.spanId
    }
    return { spanId, ...(parentId ? { parentId } : {}) }
  }

  /** True when this request read under half of what the session's previous one did. */
  cacheBust(id: string, cacheRead: number | undefined): boolean {
    if (cacheRead === undefined) return false
    const prev = this.lastRead.get(id)
    this.lastRead.set(id, cacheRead)
    return prev !== undefined && prev > 50_000 && cacheRead < prev / 2
  }

  begin(callID: string, session: string, tool: string, at = Date.now()): void {
    const parentId = this.lastChat.get(session)
    this.calls.set(callID, {
      at,
      spanId: newSpanId(),
      session,
      task: /^(task|subagent)$/i.test(tool.replace(/^mcp_/, "")),
      ...(parentId ? { parentId } : {}),
    })
    if (this.calls.size > 5000) {
      // A call whose after hook never came (aborted) must not grow the map forever.
      const cut = at - 3_600_000
      for (const [k, c] of this.calls) if (c.at < cut) this.calls.delete(k)
    }
  }

  end(callID: string): Call | undefined {
    const c = this.calls.get(callID)
    this.calls.delete(callID)
    return c
  }
}

/** List-price USD of one request; undefined for a model with no known price. */
export function costUsd(
  model: string,
  u: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cacheWrite1h: number
  },
): number | undefined {
  const p = priceOf(
    model,
    u.input + u.cacheRead + u.cacheWrite + u.cacheWrite1h,
  )
  if (!p) return undefined
  return (
    (u.input * p.input +
      u.output * p.output +
      u.cacheRead * p.cacheRead +
      u.cacheWrite * p.write5m +
      u.cacheWrite1h * p.write1h) /
    1e6
  )
}

const BUILTIN = new Set([
  "bash",
  "shell",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "list",
  "patch",
  "task",
  "subagent",
  "todowrite",
  "todoread",
  "webfetch",
  "websearch",
  "question",
  "skill",
  "execute",
  "lsp",
])

/** For an MCP tool (`<server>_<tool>`), the server name; builtin tools have none. */
export function mcpServer(tool: string): string | undefined {
  const name = tool.replace(/^mcp_/, "")
  if (BUILTIN.has(name.toLowerCase())) return undefined
  const i = name.indexOf("_")
  return i > 0 ? name.slice(0, i) : undefined
}
