import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import {
  createServer,
  request,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { connect, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { beforeEach, after, afterEach, before, describe, it } from "node:test"

import { resetConfigCache } from "../config.ts"
import type { ClaudeAccount } from "../keychain.ts"
import { closeLogger, initLogger } from "../logger.ts"
import { dataFile } from "../paths.ts"
import { openDoor, type DoorOptions, type JobAccess } from "./door.ts"
import { utcDay } from "./extra.ts"

const MODEL = "claude-opus-4-5"
const HOUR = 3_600_000
const realHome = process.env.HOME

type Seen = {
  path: string
  token: string
  headers: IncomingMessage["headers"]
  body: string
}
type Answer = (
  res: ServerResponse,
  seen: Seen,
  req: IncomingMessage,
) => void | Promise<void>

/** The fake Claude: what it saw, how it answers, how full each token is. */
let seen: Seen[] = []
let reply: Answer
let use: Record<string, { five: number; week: number; extra?: boolean }> = {}
let logged = ""
/** Everything a job got back, for the scan for logins. */
let received = ""
let upstream = ""
let doors: Array<ReturnType<typeof openDoor>> = []
let accounts: ClaudeAccount[] = []
let n = 0

const reset = (ms: number) => new Date(Date.now() + ms).toISOString()
const event = (type: string, o: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`
const START = event("message_start", {
  message: { model: MODEL, usage: { input_tokens: 10, output_tokens: 1 } },
})
const END =
  event("message_delta", { usage: { output_tokens: 20 } }) +
  event("message_stop")

const good: Answer = (res) => {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "request-id": "req_1",
    "anthropic-organization-id": "org-of-the-operator",
  })
  res.end(START + END)
}
const status =
  (code: number, headers: Record<string, string> = {}): Answer =>
  (res) => {
    res.writeHead(code, { "content-type": "application/json", ...headers })
    res.end(`{"type":"error","error":{"type":"x","message":"code ${code}"}}`)
  }

/** How often the use of an account was asked for. */
let useAsked = 0

const claude = createServer(async (req, res) => {
  let body = ""
  for await (const c of req) body += String(c)
  const path = new URL(req.url ?? "/", "http://x").pathname
  const token = (req.headers.authorization ?? "").replace("Bearer ", "")
  if (path === "/api/oauth/usage") {
    useAsked++
    const u = Object.entries(use).find(([k]) => token.startsWith(k))?.[1]
    if (!u) return void res.writeHead(500).end()
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        five_hour: { utilization: u.five, resets_at: reset(HOUR) },
        seven_day: { utilization: u.week, resets_at: reset(48 * HOUR) },
        extra_usage: {
          is_enabled: u.extra === true,
          spend_limit_reached: false,
        },
      }),
    )
    return
  }
  const s = { path, token, headers: req.headers, body }
  seen.push(s)
  await reply(res, s, req)
})

before(async () => {
  await new Promise<void>((done) => claude.listen(0, "127.0.0.1", done))
  upstream = `http://127.0.0.1:${(claude.address() as AddressInfo).port}`
})

after(() => {
  claude.closeAllConnections()
  claude.close()
  process.env.HOME = realHome
  resetConfigCache()
  closeLogger()
})

type Lent = {
  five?: number
  week?: number
  extra?: boolean
  expiresAt?: number
  policy?: object
}

/** A home, accounts named a, b, ... and a door with one job open. */
async function setup(
  lent: Record<string, Lent>,
  options: DoorOptions = {},
  settings: object = {},
): Promise<{ job: JobAccess; door: ReturnType<typeof openDoor> }> {
  n++
  const home = mkdtempSync(join(tmpdir(), "door-"))
  process.env.HOME = home
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  seen = []
  useAsked = 0
  use = {}
  logged = ""
  received = ""
  reply = good
  accounts = []
  const policy: Record<string, object> = {}
  for (const [name, a] of Object.entries(lent)) {
    const source = `${name}${n}`
    policy[source] = { enabled: true, ...a.policy }
    use[`secret-${source}-`] = {
      five: a.five ?? 10,
      week: a.week ?? 10,
      extra: a.extra,
    }
    accounts.push({
      label: name,
      source,
      credentials: {
        accessToken: `secret-${source}-access`,
        refreshToken: `secret-${source}-refresh`,
        expiresAt: a.expiresAt ?? Date.now() + 5 * HOUR,
      },
    })
  }
  writeFileSync(
    join(home, ".config", "opencode", "claude-auth.jsonc"),
    JSON.stringify({ door: { accounts: policy, ...settings } }),
  )
  resetConfigCache()
  initLogger({
    stream: new Writable({
      write(c, _, done) {
        logged += String(c)
        done()
      },
    }),
    config: { logLevel: "debug" },
  })
  const door = openDoor({
    upstream,
    accounts: () => accounts,
    renew: () => null,
    ...options,
  })
  doors.push(door)
  return { door, job: await door.open({ job: "job-1", models: [MODEL] }) }
}

afterEach(async () => {
  await Promise.all(doors.map((d) => d.closeAll()))
  doors = []
  // No answer and no log line of any case above may hold a login.
  assert.doesNotMatch(received, /secret-/)
  assert.doesNotMatch(logged, /secret-/)
  assert.doesNotMatch(logged, /door-[\w-]{43}/, "a pass was logged")
})

const BODY = {
  model: MODEL,
  max_tokens: 100,
  stream: true,
  messages: [{ role: "user", content: "hi" }],
}

async function ask(
  job: JobAccess,
  o: {
    body?: unknown
    pass?: string
    path?: string
    headers?: Record<string, string>
    signal?: AbortSignal
  } = {},
) {
  const res = await fetch(job.baseURL + (o.path ?? "/messages"), {
    method: "POST",
    headers: { "x-api-key": o.pass ?? job.pass, ...o.headers },
    body: typeof o.body === "string" ? o.body : JSON.stringify(o.body ?? BODY),
    ...(o.signal ? { signal: o.signal } : {}),
  })
  const text = await res.text()
  received += JSON.stringify([...res.headers]) + text
  return { status: res.status, headers: res.headers, text }
}

const sources = () => seen.map((s) => /secret-([a-z]+)/.exec(s.token)?.[1])

const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(what())
}

describe("serving", () => {
  it("streams the answer as it arrives", async () => {
    const { job } = await setup({ a: {} })
    let finish = () => {}
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(START)
      finish = () => res.end(END)
    }
    const res = await fetch(`${job.baseURL}/messages`, {
      method: "POST",
      headers: { "x-api-key": job.pass },
      body: JSON.stringify(BODY),
    })
    const reader = res.body!.getReader()
    const first = Buffer.from((await reader.read()).value!).toString()
    assert.match(first, /message_start/)
    finish()
    let rest = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      rest += Buffer.from(value).toString()
    }
    assert.match(rest, /message_stop/)
  })

  it("sends the login and the plugin's headers, and nothing of the pass", async () => {
    const { job } = await setup({ a: {} })
    const res = await ask(job, {
      headers: {
        "anthropic-beta": "effort-2025-11-24",
        "x-forwarded-for": "10.0.0.1",
        cookie: "c=1",
      },
    })
    assert.equal(res.status, 200)
    const [s] = seen
    assert.equal(s?.token, `secret-a${n}-access`)
    assert.match(String(s?.headers["anthropic-beta"]), /oauth-2025-04-20/)
    assert.match(String(s?.headers["anthropic-beta"]), /effort-2025-11-24/)
    for (const h of ["x-api-key", "x-forwarded-for", "cookie"]) {
      assert.equal(s?.headers[h], undefined, h)
    }
    assert.ok(!JSON.stringify(s).includes(job.pass))
    assert.equal(res.headers.get("request-id"), "req_1")
    assert.equal(res.headers.get("anthropic-organization-id"), null)
  })

  it("records the use on the account that served, for the job", async () => {
    const { job } = await setup({ a: {} })
    await ask(job)
    const line = JSON.parse(readFileSync(dataFile("usage.jsonl"), "utf8"))
    assert.equal(line.account, `a${n}`)
    assert.equal(line.session, "door:job-1")
    assert.equal(line.status, 200)
  })

  it("stops the call to Claude when the job goes away", async () => {
    const { job } = await setup({ a: {} })
    let gone = false
    reply = (res) => {
      res.on("close", () => (gone = true))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(START)
    }
    const stop = new AbortController()
    const call = ask(job, { signal: stop.signal })
    call.catch(() => {})
    await until(() => seen.length === 1)
    stop.abort()
    await assert.rejects(call)
    await until(() => gone)
  })
})

describe("the pass", () => {
  it("refuses a wrong pass, none, and that of another job", async () => {
    const { door, job } = await setup({ a: {} })
    const other = await door.open({ job: "job-2", models: [MODEL] })
    assert.notEqual(other.baseURL, job.baseURL)
    for (const pass of ["", "nonsense", other.pass]) {
      assert.equal((await ask(job, { pass })).status, 401)
    }
    assert.equal(seen.length, 0)
    assert.equal((await ask(other)).status, 200)
  })

  it("stops working when it expires", async () => {
    let now = Date.now()
    const { door } = await setup({ a: {} }, { now: () => now })
    const job = await door.open({
      job: "short",
      models: [MODEL],
      ttlSeconds: 60,
    })
    assert.equal((await ask(job)).status, 200)
    now += 60_000
    assert.equal((await ask(job)).status, 401)
    assert.equal(seen.length, 1)
  })

  it("ends the job and its calls under way when it expires", async () => {
    const { door } = await setup({ a: {} })
    const job = await door.open({ job: "s", models: [MODEL], ttlSeconds: 0.3 })
    let gone = false
    reply = (res) => {
      res.on("close", () => (gone = true))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(START)
    }
    await assert.rejects(ask(job))
    await until(() => gone)
    await assert.rejects(ask(job), "the address is still open")
  })

  it("keeps a call under way when the pass is renewed in time", async () => {
    const { door } = await setup({ a: {} })
    const job = await door.open({ job: "s", models: [MODEL], ttlSeconds: 0.3 })
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(START)
      setTimeout(() => res.end(END), 500)
    }
    const call = ask(job)
    await until(() => seen.length === 1)
    await door.open({ job: "s", models: [MODEL], ttlSeconds: 60 })
    assert.match((await call).text, /message_stop/)
  })

  it("is replaced when the job is opened again", async () => {
    const { door, job } = await setup({ a: {} })
    const again = await door.open({ job: "job-1", models: [MODEL] })
    assert.equal(again.baseURL, job.baseURL)
    assert.equal((await ask(job)).status, 401)
    assert.equal((await ask(again)).status, 200)
  })

  it("dies with the job, and its calls under way with it", async () => {
    const { door, job } = await setup({ a: {} })
    let gone = false
    reply = (res) => {
      res.on("close", () => (gone = true))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(START)
    }
    const call = ask(job)
    call.catch(() => {})
    await until(() => seen.length === 1)
    await door.close("job-1")
    await assert.rejects(call)
    await until(() => gone)
    await assert.rejects(ask(job))
    const next = await door.open({ job: "job-1", models: [MODEL] })
    assert.equal((await ask(next, { pass: job.pass })).status, 401)
  })
})

describe("what a job may ask", () => {
  it("refuses other models, endpoints, methods and broken bodies", async () => {
    const { job } = await setup({ a: {} })
    const cases: Array<[number, Parameters<typeof ask>[1]]> = [
      [403, { body: { ...BODY, model: "claude-other" } }],
      [403, { body: {} }],
      [403, { body: "null" }],
      [400, { body: "{" }],
      [404, { path: "/organizations" }],
      [404, { path: "/messages/batches" }],
      [404, { path: "/../api/oauth/usage" }],
      [403, { headers: { origin: "https://example.com" } }],
    ]
    for (const [code, o] of cases) {
      const res = await ask(job, o)
      assert.equal(res.status, code, JSON.stringify(o))
      assert.equal(res.headers.get("x-door-unsent"), "1")
    }
    const get = await fetch(`${job.baseURL}/messages`, {
      headers: { "x-api-key": job.pass },
    })
    assert.equal(get.status, 404)
    assert.equal(seen.length, 0)
  })

  it("refuses a foreign Host", async () => {
    const { job } = await setup({ a: {} })
    const code = await new Promise((done, fail) => {
      const req = request(
        `${job.baseURL}/messages`,
        {
          method: "POST",
          headers: { host: "evil.example", "x-api-key": job.pass },
        },
        (res) => {
          res.resume()
          done(res.statusCode)
        },
      )
      req.on("error", fail)
      req.end("{}")
    })
    assert.equal(code, 421)
  })

  it("refuses a body over the limit", async () => {
    const { job } = await setup({ a: {} }, { maxBodyBytes: 1000 })
    const big = {
      ...BODY,
      messages: [{ role: "user", content: "x".repeat(2000) }],
    }
    assert.equal((await ask(job, { body: big })).status, 413)
    assert.equal(seen.length, 0)
  })

  it("refuses more calls at once than allowed", async () => {
    const { job } = await setup({ a: {} }, { maxCallsPerJob: 1 })
    let finish = () => {}
    reply = (res, s, req) => {
      finish = () => void good(res, s, req)
    }
    const first = ask(job)
    await until(() => seen.length === 1)
    const second = await ask(job)
    assert.equal(second.status, 429)
    assert.equal(second.headers.get("x-door-wait-until"), null)
    finish()
    assert.equal((await first).status, 200)
  })

  it("sends what it checked when a key is given twice", async () => {
    const { job } = await setup({ a: {} })
    const raw = JSON.stringify(BODY).replace("{", '{"model":"claude-other",')
    assert.equal((await ask(job, { body: raw })).status, 200)
    assert.ok(!seen[0]?.body.includes("claude-other"))
  })
})

describe("what a job tries to slip past the door", () => {
  /** One request as written, since a client library would tidy the target. */
  const raw = (job: JobAccess, target: string) =>
    new Promise<string>((done, fail) => {
      const { host, hostname, port } = new URL(job.baseURL)
      const body = JSON.stringify(BODY)
      const s = connect(Number(port), hostname, () =>
        s.write(
          `POST ${target} HTTP/1.1\r\nhost: ${host}\r\nx-api-key: ${job.pass}\r\nconnection: close\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
        ),
      )
      let text = ""
      s.on("data", (c) => (text += String(c)))
      s.on("error", fail)
      s.on("close", () => {
        received += text
        done(text)
      })
    })

  it("cannot choose the host that gets the login", async () => {
    const hosts: string[] = []
    const { job } = await setup(
      { a: {} },
      {
        fetchImpl: ((url: string | URL, init?: RequestInit) => {
          hosts.push(new URL(url).origin)
          return new URL(url).origin === upstream
            ? fetch(url, init)
            : Promise.resolve(new Response("{}"))
        }) as typeof fetch,
      },
    )
    for (const target of [
      "//evil.example/v1/messages",
      "http://evil.example/v1/messages",
      "/\\evil.example/v1/messages",
      "/v1/../v1/messages",
      "/v1/messages?x=1",
    ]) {
      assert.match(await raw(job, target), /^HTTP\/1\.1 404 /, target)
    }
    assert.equal(seen.length, 0)
    assert.deepEqual(hosts, [])
    assert.match(await raw(job, "/v1/messages?beta=true"), /^HTTP\/1\.1 200 /)
    assert.ok(hosts.every((h) => h === upstream))
  })

  it("cannot ask for what is paid apart, on an account with allowance left", async () => {
    const { job } = await setup({ a: { extra: true } })
    for (const extra of [
      { speed: "fast" },
      { service_tier: "priority" },
      { container: "c" },
      { mcp_servers: [] },
      { betas: ["fast-mode-2026-02-01"] },
      { fallbacks: [{ model: "claude-other" }] },
      { output_config: { task: 1 } },
    ]) {
      const res = await ask(job, { body: { ...BODY, ...extra } })
      assert.equal(res.status, 403, JSON.stringify(extra))
      assert.equal(res.headers.get("x-door-unsent"), "1")
    }
    assert.equal(seen.length, 0)
  })

  it("cannot reach another model through a tool", async () => {
    const { job } = await setup({ a: {} })
    for (const tools of [
      [{ type: "advisor_20260301", name: "advisor", model: "claude-other" }],
      [{ type: "web_search_20250305", name: "web_search" }],
      [{ type: null, name: "x" }],
      [{ name: "x", input_schema: {}, model: "claude-other" }],
      [null],
      { type: "advisor_20260301" },
    ]) {
      const res = await ask(job, { body: { ...BODY, tools } })
      assert.equal(res.status, 403, JSON.stringify(tools))
    }
    assert.equal(seen.length, 0)
    const own = {
      name: "task",
      input_schema: {
        type: "object",
        properties: { model: { type: "string" } },
      },
    }
    const res = await ask(job, {
      body: { ...BODY, tools: [own, { ...own, name: "b", type: "custom" }] },
    })
    assert.equal(res.status, 200)
  })

  it("sends only known headers and betas on", async () => {
    const { job } = await setup({ a: { extra: true } })
    await ask(job, {
      headers: {
        "anthropic-beta":
          "fast-mode-2026-02-01, context-1m-2025-08-07,fine-grained-tool-streaming-2025-05-14",
        "anthropic-organization-id": "o",
        "x-stainless-lang": "job",
        "x-organization-uuid": "o",
        "x-other": "o",
      },
    })
    const h = seen[0]!.headers
    assert.match(String(h["anthropic-beta"]), /fine-grained-tool-streaming/)
    assert.doesNotMatch(String(h["anthropic-beta"]), /fast-mode|context-1m/)
    assert.equal(h["x-stainless-lang"], "js")
    for (const k of [
      "anthropic-organization-id",
      "x-organization-uuid",
      "x-other",
    ]) {
      assert.equal(h[k], undefined, k)
    }
  })

  const long = {
    ...BODY,
    messages: [{ role: "user", content: "x".repeat(200_001) }],
  }
  const counted =
    (tokens: unknown): Answer =>
    (res, s, req) => {
      if (!s.path.startsWith("/v1/messages/count_tokens")) {
        return good(res, s, req)
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ input_tokens: tokens }))
    }

  /** A turn with `block`, after a tool result that holds `result`. */
  const media = (block: object, result: object[] = []) => ({
    ...BODY,
    messages: [
      { role: "user", content: "look" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t", name: "read", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t", content: result },
          block,
        ],
      },
    ],
  })
  const linked = {
    type: "document",
    source: { type: "url", url: "https://example.com/a.pdf" },
  }

  it("cannot send media that lies elsewhere, which may change once counted", async () => {
    const text = { type: "text", text: "hi" }
    for (const body of [
      media(linked),
      media({ type: "image", source: { type: "url", url: "https://e.com/a" } }),
      media({ type: "image", source: { type: "file", file_id: "file_1" } }),
      media({ type: "image", source: { type: "later" } }),
      media({
        type: "document",
        source: { type: "content", content: [linked] },
      }),
      media(text, [linked]),
    ]) {
      const { job } = await setup({ a: { extra: true } })
      reply = counted(10)
      const res = await ask(job, { body })
      assert.equal(res.status, 400, JSON.stringify(body))
      assert.match(res.text, /media must be inline/)
      assert.equal(res.headers.get("x-door-unsent"), "1")
      assert.equal(seen.length, 0)
    }
  })

  it("sends inline media, and linked media that a booking covers", async () => {
    const pixel = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AA==" },
    }
    const free = await setup({ a: {} })
    reply = counted(10)
    assert.equal((await ask(free.job, { body: media(pixel) })).status, 200)
    assert.equal(seen.length, 2)

    const booked = await setup({
      a: {
        five: 100,
        extra: true,
        policy: { paidExtra: true, paidExtraDailyMaxUsd: 500 },
      },
    })
    assert.equal((await ask(booked.job, { body: media(linked) })).status, 200)
    assert.equal(seen.length, 1)
  })

  it("cannot send a prompt that may need paid extra", async () => {
    const pdf = {
      ...BODY,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "AA==",
              },
            },
          ],
        },
      ],
    }
    for (const [body, tokens] of [
      [long, 200_001],
      [long, undefined],
      [pdf, 900_000],
    ] as const) {
      const { job } = await setup({ a: { extra: true } })
      reply = counted(tokens)
      const res = await ask(job, { body })
      assert.equal(res.status, 400)
      assert.match(res.text, /prompt is too long/)
      assert.equal(res.headers.get("x-door-unsent"), "1")
      assert.equal(seen.length, 1)
      assert.match(seen[0]!.path, /count_tokens/)
    }
  })

  it("sends a large body whose tokens fit", async () => {
    const { job } = await setup({ a: {} })
    reply = counted(60_000)
    assert.equal((await ask(job, { body: long })).status, 200)
    assert.equal(seen.length, 2)
    assert.deepEqual(Object.keys(JSON.parse(seen[0]!.body)).sort(), [
      "messages",
      "model",
      "system",
    ])
  })
})

describe("calls that overlap", () => {
  it("renew a refused login once between them", async () => {
    let renewals = 0
    const { job } = await setup(
      { a: {} },
      {
        renew: (a) => {
          renewals++
          return {
            ...a.credentials,
            accessToken: `secret-a${n}-new${renewals}`,
          }
        },
      },
    )
    const held: Array<() => void> = []
    reply = (res, s, req) => {
      if (s.token.includes("-new")) return good(res, s, req)
      held.push(() => void status(401)(res, s, req))
    }
    const calls = [ask(job), ask(job)]
    await until(() => held.length === 2)
    held[0]!()
    assert.equal((await calls[0]!).status, 200)
    held[1]!()
    assert.equal((await calls[1]!).status, 200)
    assert.equal(renewals, 1)
    assert.deepEqual(
      seen.slice(2).map((s) => s.token),
      [`secret-a${n}-new1`, `secret-a${n}-new1`],
    )
  })

  it("try a renewal that fails once between them", async () => {
    let renewals = 0
    const { job } = await setup(
      { a: {} },
      {
        renew: () => {
          renewals++
          return null
        },
      },
    )
    const held: Array<() => void> = []
    reply = (res, s, req) => void held.push(() => void status(401)(res, s, req))
    const calls = [ask(job), ask(job)]
    await until(() => held.length === 2)
    for (const h of held) h()
    for (const c of calls) assert.equal((await c).status, 403)
    assert.equal(renewals, 1)
  })
})

describe("choosing the account", () => {
  it("takes the emptiest and then stays with it", async () => {
    const { job } = await setup({ a: { five: 50 }, b: { five: 20 } })
    await ask(job)
    use[`secret-b${n}-`]!.five = 80
    await ask(job)
    assert.deepEqual(sources(), ["b", "b"])
  })

  it("moves on when the account refuses, and stays there", async () => {
    const { job } = await setup({ a: { five: 10 }, b: { five: 20 } })
    reply = (res, s, req) =>
      s.token.startsWith("secret-a")
        ? status(429, { "retry-after": "3600" })(res, s, req)
        : good(res, s, req)
    assert.equal((await ask(job)).status, 200)
    assert.equal((await ask(job)).status, 200)
    assert.deepEqual(sources(), ["a", "b", "b"])
  })

  it("uses only accounts lent to jobs", async () => {
    const { job } = await setup({
      a: { five: 10, policy: { enabled: false } },
      b: { five: 60 },
    })
    await ask(job)
    assert.deepEqual(sources(), ["b"])
  })

  it("serves at 84.9% and says until when to wait at 85%", async () => {
    const below = await setup({ a: { five: 84.9 } })
    assert.equal((await ask(below.job)).status, 200)

    const at = await setup({ a: { five: 85 }, b: { week: 85 } })
    const res = await ask(at.job)
    assert.equal(res.status, 429)
    const wait = Number(res.headers.get("x-door-wait-until"))
    const want = (Date.now() + HOUR) / 1000
    assert.ok(Math.abs(wait - want) < 10, `${wait}, want about ${want}`)
    assert.match(res.text, /wait until 20/)
    assert.equal(res.headers.get("x-door-unsent"), "1")
    assert.equal(seen.length, 0, "Claude was asked although all are full")
  })

  it("does not serve from an account whose use cannot be read", async () => {
    const { job } = await setup({ a: {} })
    use = {}
    const res = await ask(job)
    assert.equal(res.status, 429)
    assert.ok(res.headers.get("x-door-wait-until"))
    assert.equal(seen.length, 0)
  })

  it("does not spin when every account refuses", async () => {
    const { job } = await setup({ a: {}, b: {} })
    reply = status(429, { "retry-after": "3600" })
    const res = await ask(job)
    assert.equal(res.status, 429)
    assert.ok(res.headers.get("x-door-wait-until"))
    assert.equal(seen.length, 2)
    await ask(job)
    assert.equal(seen.length, 2)
  })
})

describe("errors of Claude", () => {
  it("401: renews once, tries again, and then goes on", async () => {
    let renewals = 0
    const { job } = await setup(
      { a: {} },
      {
        renew: (a, threshold) => {
          renewals++
          assert.equal(threshold, Number.POSITIVE_INFINITY)
          return {
            ...a.credentials,
            accessToken: a.credentials.accessToken.replace("access", "new"),
          }
        },
      },
    )
    reply = (res, s, req) =>
      s.token.endsWith("-new") ? good(res, s, req) : status(401)(res, s, req)
    assert.equal((await ask(job)).status, 200)
    assert.equal((await ask(job)).status, 200)
    assert.equal(renewals, 1)
    assert.equal(seen.length, 3)
  })

  it("401 for good: a login fault, without a loop", async () => {
    const { job } = await setup({ a: {} }, { renew: (a) => a.credentials })
    reply = status(401)
    const res = await ask(job)
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-door-login"), "refused")
    assert.equal(seen.length, 2)
  })

  it("403: sets the account aside and takes the next", async () => {
    const { job } = await setup({ a: { five: 5 }, b: { five: 20 } })
    reply = (res, s, req) =>
      s.token.startsWith("secret-a")
        ? status(403)(res, s, req)
        : good(res, s, req)
    assert.equal((await ask(job)).status, 200)
    assert.deepEqual(sources(), ["a", "b"])
  })

  it("429 and 529 that pass quickly are waited out", async () => {
    for (const code of [429, 529]) {
      const { job } = await setup({ a: {} })
      reply = (res, s, req) =>
        seen.length === 1
          ? status(code, { "retry-after": "0" })(res, s, req)
          : good(res, s, req)
      assert.equal((await ask(job)).status, 200)
      assert.equal(seen.length, 2)
    }
  })

  it("529 that lasts and 500 reach the job as they are", async () => {
    for (const [code, calls] of [
      [529, 4],
      [500, 1],
    ] as const) {
      const { job } = await setup({ a: {}, b: {} })
      reply = status(code, { "retry-after": "0", "request-id": "req_9" })
      const res = await ask(job)
      assert.equal(res.status, code)
      assert.equal(res.headers.get("request-id"), "req_9")
      assert.ok(seen.length <= calls, `${seen.length} calls`)
      assert.equal(new Set(sources()).size, 1)
    }
  })

  it("takes the login out of an error that quotes it", async () => {
    const { job } = await setup({ a: {} })
    reply = (res, s) => {
      res.writeHead(400, {
        "content-type": "application/json",
        "request-id": s.token,
        "x-echo": s.token,
      })
      res.end(`{"error":"${s.token} and secret-a${n}-refresh"}`)
    }
    const res = await ask(job)
    assert.equal(res.status, 400)
    assert.match(res.text, /\[removed\] and \[removed\]/)
  })

  it("takes out a login that lies across the cut of a long error", async () => {
    const { job } = await setup({ a: {} })
    reply = (res, s) => {
      res.writeHead(400, { "content-type": "text/plain" })
      res.end("x".repeat((64 << 10) - 10) + s.token)
    }
    const res = await ask(job)
    assert.equal(res.status, 400)
    assert.doesNotMatch(res.text, /secret/)
  })

  it("a connection that breaks is a 502 without details", async () => {
    const { job } = await setup({ a: {} })
    reply = (res) => void res.destroy()
    const res = await ask(job)
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("x-door-unsent"), null)
  })

  it("does not follow a redirect with the login", async () => {
    const { job } = await setup({ a: {} })
    reply = status(307, { location: `${upstream}/elsewhere` })
    assert.equal((await ask(job)).status, 502)
    assert.equal(seen.length, 1)
  })
})

describe("the login's end", () => {
  it("renews a login about to end before it is used", async () => {
    const { job } = await setup(
      { a: { expiresAt: Date.now() + 1000 } },
      {
        renew: (a) => ({
          ...a.credentials,
          accessToken: a.credentials.accessToken.replace("access", "new"),
          expiresAt: Date.now() + HOUR,
        }),
      },
    )
    assert.equal((await ask(job)).status, 200)
    assert.equal(seen[0]?.token, `secret-a${n}-new`)
  })

  it("answers a login that cannot be renewed as a login fault", async () => {
    const { job } = await setup({ a: { expiresAt: 0 } })
    const res = await ask(job)
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-door-login"), "refused")
    assert.equal(seen.length, 0)
  })
})

describe("a run of fixed length", () => {
  const MIN = 60_000
  let renews = 0
  const never = () => {
    renews++
    return null
  }
  beforeEach(() => (renews = 0))
  const start = (minutesLeft: number, o: DoorOptions = {}) =>
    setup(
      { a: { expiresAt: Date.now() + minutesLeft * MIN } },
      { renew: never, ...o },
      { runMinutes: 60 },
    )

  it("starts on a login that outlives it by the margin, and serves", async () => {
    const { job } = await start(76)
    assert.equal((await ask(job)).status, 200)
  })

  it("does not start on a login that ends too soon, and names no account", async () => {
    await assert.rejects(start(74), (err: Error) => {
      assert.match(err.message, /^door: a lent login ends before this run/)
      assert.doesNotMatch(err.message, new RegExp(`a${n}|secret|\\d{4}-\\d\\d`))
      return true
    })
    assert.equal(seen.length, 0)
  })

  it("does not start when a lent login is not found", async () => {
    await assert.rejects(
      start(300, { accounts: () => [] }),
      /door: a lent login was not found/,
    )
  })

  it("sends nothing after its time, and says why", async () => {
    let now = Date.now()
    const { job } = await start(300, { now: () => now })
    now += 61 * MIN
    const res = await ask(job)
    assert.equal(res.status, 403)
    assert.match(res.headers.get("x-door-login") ?? "", /time/)
    assert.equal(res.headers.get("x-door-unsent"), "1")
    assert.equal(seen.length, 0)
    assert.equal(useAsked, 0)
  })

  it("sends no second call once its time is over", async () => {
    let now = Date.now()
    const { job } = await start(300, { now: () => now })
    reply = (res, s, req) => {
      now += 61 * MIN
      if (!s.path.includes("count_tokens")) return good(res, s, req)
      res.writeHead(200, { "content-type": "application/json" })
      res.end('{"input_tokens":10}')
    }
    const res = await ask(job, {
      body: {
        ...BODY,
        messages: [{ role: "user", content: "x".repeat(200_001) }],
      },
    })
    assert.equal(res.status, 403)
    assert.match(res.headers.get("x-door-login") ?? "", /time/)
    assert.equal(seen.length, 1)
  })
  it("401: never renews, and goes on only with a login another process stored", async () => {
    const { job } = await start(300)
    reply = status(401)
    const res = await ask(job)
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-door-login"), "refused")
    assert.equal(seen.length, 1)
    assert.equal(renews, 0)
  })

  it("401: goes on with a login another process stored", async () => {
    let reads = 0
    const { job } = await start(300, {
      accounts: () =>
        reads++ === 0
          ? accounts
          : accounts.map((a) => ({
              ...a,
              credentials: {
                ...a.credentials,
                accessToken: a.credentials.accessToken.replace("access", "new"),
              },
            })),
    })
    reply = (res, s, req) =>
      s.token.endsWith("new") ? good(res, s, req) : status(401)(res, s, req)
    assert.equal((await ask(job)).status, 200)
    assert.equal(seen.length, 2)
  })
})

describe("paid extra", () => {
  const paid = (max: number) => ({ paidExtra: true, paidExtraDailyMaxUsd: max })
  const spent = () =>
    JSON.parse(readFileSync(dataFile("door-extra.json"), "utf8"))[
      utcDay(Date.now())
    ][`a${n}`] as number

  it("is off unless the account allows it", async () => {
    const { job } = await setup({ a: { five: 100, extra: true } })
    assert.equal((await ask(job)).status, 429)
    assert.equal(seen.length, 0)
  })

  it("is used when allowed, and books what the call cost", async () => {
    const { job } = await setup({
      a: { five: 100, extra: true, policy: paid(5) },
    })
    assert.equal((await ask(job)).status, 200)
    const cost = spent()
    assert.ok(cost > 0 && cost < 0.001, `booked ${cost}`)
  })

  it("comes after an account with allowance left", async () => {
    const { job } = await setup({
      a: { five: 100, extra: true, policy: paid(5) },
      b: { five: 80 },
    })
    await ask(job)
    assert.deepEqual(sources(), ["b"])
  })

  it("stops at the daily maximum, before the call", async () => {
    const { job } = await setup({
      a: { five: 100, extra: true, policy: paid(0.0001) },
    })
    const res = await ask(job)
    assert.equal(res.status, 429)
    assert.ok(res.headers.get("x-door-wait-until"))
    assert.equal(seen.length, 0)
  })

  it("keeps the worst case of a stream that broke off", async () => {
    const { job } = await setup({
      a: { five: 100, extra: true, policy: paid(5) },
    })
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(START)
    }
    await ask(job)
    assert.ok(spent() > 0.002, `booked ${spent()}`)
  })

  it("does not start when a daily maximum is missing", async () => {
    await assert.rejects(
      setup({ a: { policy: { paidExtra: true } } }),
      /paidExtraDailyMaxUsd/,
    )
  })
})

it("opens only on 127.0.0.1 and asks for sensible jobs", async () => {
  const { door, job } = await setup({ a: {} })
  assert.match(job.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  await assert.rejects(door.open({ job: "", models: [MODEL] }))
  await assert.rejects(door.open({ job: "x", models: [] }))
  await assert.rejects(door.open({ job: "x", models: ["*"] }))
  await assert.rejects(
    door.open({ job: "x", models: [MODEL], ttlSeconds: 90_000 }),
  )
})
