import assert from "node:assert/strict"
import { request } from "node:http"
import { Writable } from "node:stream"
import { after, before, describe, it } from "node:test"

import { closeLogger, initLogger } from "./logger.ts"
import { setup } from "./v2.ts"

type Call = { url: string; init: RequestInit }

const HEADER = "x-claude-accounts-token"

let logged = ""
const calls: Call[] = []
let respond = async (): Promise<Response> => new Response("ok")
let baseURL = ""
let secret = ""
let cleanup: () => unknown = () => {}

/** The smallest V2 context that lets setup() start the proxy and edit the provider. */
function context() {
  const draft: {
    settings?: { baseURL?: string }
    headers?: Record<string, string>
  } = {}
  const registration = { dispose: async () => {} }
  const none = async () => registration
  const ctx = {
    location: { directory: "/tmp", project: { directory: "/tmp" } },
    options: {},
    provider: {
      transform: async (cb: (editor: unknown) => void) => {
        cb({ update: (_: string, fn: (p: typeof draft) => void) => fn(draft) })
        return registration
      },
    },
    model: { transform: none },
    session: { hook: none },
    integration: { transform: none, reload: async () => {} },
    tool: { transform: none },
  }
  return { ctx, draft }
}

before(async () => {
  initLogger({
    stream: new Writable({
      write(chunk, _, done) {
        logged += String(chunk)
        done()
      },
    }),
    config: { logLevel: "debug" },
  })
  const { ctx, draft } = context()
  cleanup = (await setup(
    ctx as never,
    (async () => ({
      auth: {
        provider: "anthropic",
        loader: async () => ({
          fetch: async (url: string, init: RequestInit) => {
            calls.push({ url, init })
            return respond()
          },
        }),
        methods: [],
      },
    })) as never,
  )) as () => unknown
  baseURL = String(draft.settings?.baseURL)
  secret = draft.headers?.[HEADER] ?? ""
})

after(async () => {
  await cleanup()
  closeLogger()
})

/** node:http rather than fetch: it lets a test set Host and hold the body back. */
function send(
  headers: Record<string, string>,
  { finish = true } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${baseURL}/messages`,
      { method: "POST", headers },
      (res) => {
        let body = ""
        res.on("data", (c) => (body += String(c)))
        res.on("end", () => {
          req.destroy()
          resolve({ status: res.statusCode ?? 0, body })
        })
      },
    )
    req.on("error", reject)
    if (finish) req.end("{}")
    else req.write("{")
  })
}

describe("v2 proxy authentication", () => {
  it("hands the provider a secret of at least 32 bytes, outside the URL", () => {
    assert.ok(Buffer.from(secret, "base64url").length >= 32)
    assert.ok(!baseURL.includes(secret))
  })

  const refused: Array<[string, () => Record<string, string>]> = [
    ["no secret", () => ({})],
    ["a wrong secret", () => ({ [HEADER]: "x".repeat(secret.length) })],
    ["a short secret", () => ({ [HEADER]: "x" })],
    [
      "a browser origin",
      () => ({ [HEADER]: secret, origin: "https://evil.example" }),
    ],
    ["a foreign host", () => ({ [HEADER]: secret, host: "evil.example" })],
  ]
  for (const [name, headers] of refused) {
    it(`refuses ${name} with 403 before claudeFetch`, async () => {
      calls.length = 0
      assert.equal((await send(headers())).status, 403)
      assert.equal(calls.length, 0)
    })
  }

  it("refuses without waiting for the body", async () => {
    assert.equal((await send({}, { finish: false })).status, 403)
  })

  // Appended to the upstream origin, this would name another host.
  it("refuses a request target that is not a path", async () => {
    calls.length = 0
    const status = await new Promise((resolve, reject) => {
      const { port } = new URL(baseURL)
      request(
        {
          port,
          host: "127.0.0.1",
          path: "munity://x",
          headers: { [HEADER]: secret },
        },
        (res) => resolve(res.resume().statusCode),
      )
        .on("error", reject)
        .end()
    })
    assert.equal(status, 403)
    assert.equal(calls.length, 0)
  })

  it("forwards a right secret, and keeps it from upstream", async () => {
    calls.length = 0
    assert.equal((await send({ [HEADER]: secret })).status, 200)
    const sent = new Headers(calls[0]?.init.headers)
    assert.equal(sent.get(HEADER), null)
    assert.ok(!JSON.stringify([...sent, calls[0]?.url]).includes(secret))
  })

  it("streams the response as it arrives", async () => {
    let finish = () => {}
    respond = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("one"))
            finish = () => {
              controller.enqueue(new TextEncoder().encode("two"))
              controller.close()
            }
          },
        }),
      )
    const res = await fetch(`${baseURL}/messages`, {
      method: "POST",
      headers: { [HEADER]: secret },
      body: "{}",
    })
    const reader = res.body!.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), "one")
    finish()
    assert.equal(new TextDecoder().decode((await reader.read()).value), "two")
  })

  it("never writes the secret to the log or an error", async () => {
    respond = async () => {
      throw new Error("upstream broke")
    }
    const res = await send({ [HEADER]: secret })
    assert.equal(res.status, 502)
    assert.ok(!res.body.includes(secret))
    assert.match(logged, /v2_proxy_listening/)
    assert.match(logged, /v2_proxy_error/)
    assert.ok(!logged.includes(secret))
  })
})
