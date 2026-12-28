import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { primeConfig, resetConfigCache } from "./config.ts"
import { SESSION_HEADER } from "./balance/sessions.ts"
import { STEP_UP_ACTION } from "./models.ts"
import { PLUGIN_ID, setup } from "./v2.ts"

type Callback = (event: Record<string, unknown>) => unknown

/** A V2 context that records what the adapter registers. */
function fakeContext() {
  const providerEdits: Array<(editor: unknown) => void> = []
  const modelEdits: Array<(editor: unknown) => void> = []
  const sessionHooks = new Map<string, Callback[]>()
  const tools: Array<{
    name: string
    execute: (i: unknown, c: unknown) => Promise<{ content: string }>
  }> = []
  const methods: unknown[] = []
  const registration = { dispose: async () => {} }
  const ctx = {
    location: { directory: "/tmp", project: { directory: "/tmp" } },
    options: {},
    provider: {
      transform: async (cb: (editor: unknown) => void) => {
        providerEdits.push(cb)
        return registration
      },
    },
    model: {
      transform: async (cb: (editor: unknown) => void) => {
        modelEdits.push(cb)
        return registration
      },
    },
    session: {
      get: async () => ({}),
      hook: async (name: string, cb: Callback) => {
        sessionHooks.set(name, [...(sessionHooks.get(name) ?? []), cb])
        return registration
      },
    },
    integration: {
      transform: async (cb: (editor: unknown) => void) => {
        cb({ method: { update: (m: unknown) => methods.push(m) } })
        return registration
      },
      reload: async () => {},
    },
    tool: {
      transform: async (cb: (editor: unknown) => void) => {
        cb({ add: (t: (typeof tools)[number]) => tools.push(t) })
        return registration
      },
    },
  }
  return { ctx, providerEdits, modelEdits, sessionHooks, tools, methods }
}

describe("v2 adapter", () => {
  it("offers a web search that goes through the V1 fetch under the asking session", async () => {
    let session: string | null = null
    const v1 = async () => ({
      auth: {
        provider: "anthropic",
        loader: async () => ({
          fetch: async (_input: string, init: RequestInit) => {
            session = new Headers(init.headers).get(SESSION_HEADER)
            return Response.json({
              content: [
                {
                  type: "web_search_tool_result",
                  content: [{ url: "https://a.test", title: "A" }],
                },
              ],
            })
          },
        }),
        methods: [],
      },
    })
    const { ctx } = fakeContext()
    const before: Callback[] = []
    const providers: Array<{
      id: string
      execute: (i: unknown, c: unknown) => Promise<unknown>
    }> = []
    const cleanup = await setup(
      {
        ...ctx,
        tool: {
          ...ctx.tool,
          hook: async (name: string, cb: Callback) => {
            if (name === "execute.before") before.push(cb)
          },
        },
        websearch: {
          transform: async (cb: (editor: unknown) => void) =>
            cb({ add: (p: (typeof providers)[number]) => providers.push(p) }),
        },
      } as never,
      v1 as never,
    )
    try {
      assert.equal(providers[0]?.id, "claude-accounts")
      for (const hook of before)
        await hook({
          tool: "websearch",
          sessionID: "ses_9",
          input: { query: "q" },
        })
      const results = await providers[0]!.execute(
        { query: "q" },
        { signal: new AbortController().signal },
      )
      assert.deepEqual(results, [
        { url: "https://a.test", title: "A", time: {} },
      ])
      assert.equal(session, "ses_9")
    } finally {
      await (cleanup as undefined | (() => unknown))?.()
    }
  })

  it("routes the anthropic provider through the V1 fetch and adapts its hooks", async () => {
    const seen: Array<{ url: string; body: unknown; session: string | null }> =
      []
    const events: unknown[] = []
    const v1 = async () => ({
      event: async ({ event }: { event: unknown }) => void events.push(event),
      "chat.headers": async (
        input: { sessionID: string },
        output: { headers: Record<string, string> },
      ) => {
        output.headers["x-test-session"] = input.sessionID
      },
      auth: {
        provider: "anthropic",
        loader: async () => ({
          fetch: async (input: string, init: RequestInit) => {
            seen.push({
              url: input,
              body: init.body,
              session: new Headers(init.headers).get("x-test-session"),
            })
            return new Response("data: ok\n\n", {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })
          },
        }),
        methods: [],
      },
      tool: {
        echo: {
          description: "echo",
          args: {},
          execute: async () => "echoed",
        },
      },
    })

    const { ctx, providerEdits, sessionHooks, tools } = fakeContext()
    const cleanup = await setup(ctx as never, v1 as never)
    try {
      // A compaction reaches the V1 event hook once.
      for (const hook of sessionHooks.get("compaction") ?? [])
        await hook({
          sessionID: "ses_1",
          model: { providerID: "anthropic", id: "claude-x" },
          system: [],
        })
      assert.deepEqual(events, [
        { type: "session.compacted", properties: { sessionID: "ses_1" } },
      ])

      // The provider's baseURL now points at the loopback proxy.
      const draft: {
        settings?: Record<string, unknown>
        headers?: Record<string, string>
      } = {}
      providerEdits[0]!({
        update: (_id: string, fn: (p: typeof draft) => void) => fn(draft),
      })
      const baseURL = String(draft.settings?.baseURL)
      assert.match(baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)

      // chat.headers became a model.request hook.
      const headers: Record<string, string> = {}
      await sessionHooks.get("model.request")![0]!({
        sessionID: "ses_1",
        agent: "build",
        model: { providerID: "anthropic", id: "claude-x" },
        headers,
      })
      assert.equal(headers["x-test-session"], "ses_1")

      // A request to the proxy reaches the V1 fetch against the real upstream.
      const res = await fetch(`${baseURL}/messages?beta=true`, {
        method: "POST",
        headers: {
          ...draft.headers,
          ...headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "claude-x" }),
      })
      assert.equal(res.status, 200)
      assert.equal(await res.text(), "data: ok\n\n")
      assert.equal(
        seen[0]?.url,
        "https://api.anthropic.com/v1/messages?beta=true",
      )
      assert.equal(seen[0]?.body, JSON.stringify({ model: "claude-x" }))
      assert.equal(seen[0]?.session, "ses_1")

      // V1 tools are registered with V2 results.
      assert.equal(tools[0]?.name, "echo")
      assert.deepEqual(await tools[0]!.execute({}, {}), { content: "echoed" })
    } finally {
      await (cleanup as () => void)()
    }
  })

  it("caps the context window at contextLimit and leaves smaller models alone", async () => {
    primeConfig("/tmp", { contextLimit: 400000 })
    try {
      const { ctx, modelEdits } = fakeContext()
      await setup(ctx as never, (async () => ({})) as never)
      const models = [
        { providerID: "anthropic", id: "big", limit: { context: 1000000 } },
        { providerID: "anthropic", id: "small", limit: { context: 200000 } },
      ]
      for (const edit of modelEdits) {
        edit({
          list: () => models,
          update: (_p: string, id: string, fn: (m: unknown) => void) =>
            fn(models.find((m) => m.id === id)),
        })
      }
      assert.deepEqual(
        models.map((m) => m.limit.context),
        [400000, 200000],
      )
    } finally {
      resetConfigCache()
    }
  })

  it("keeps a step up asking when the rules would allow it", async () => {
    let evaluate: ((e: { action: string; effect: string }) => void) | undefined
    const { ctx } = fakeContext()
    await setup(
      {
        ...ctx,
        permission: {
          assert: async () => {},
          hook: async (_: string, cb: typeof evaluate) => {
            evaluate = cb
          },
        },
      } as never,
      (async () => ({
        tool: { t: { description: "", args: {}, execute: async () => "" } },
      })) as never,
    )
    const rule = (action: string, effect: string) => {
      const e = { action, effect }
      evaluate!(e)
      return e.effect
    }
    assert.equal(rule(STEP_UP_ACTION, "allow"), "ask")
    assert.equal(rule(`${STEP_UP_ACTION}: a -> b`, "allow"), "ask")
    assert.equal(rule(STEP_UP_ACTION, "deny"), "deny")
    assert.equal(rule("read", "allow"), "allow")
  })

  it("offers no way to ask where an allow rule cannot be turned back", async () => {
    let seen: Record<string, unknown> = {}
    const { ctx, tools } = fakeContext()
    await setup(
      { ...ctx, permission: { assert: async () => {} } } as never,
      (async () => ({
        tool: {
          t: {
            description: "",
            args: {},
            execute: async (_: unknown, c: Record<string, unknown>) => {
              seen = c
              return ""
            },
          },
        },
      })) as never,
    )
    await tools.find((t) => t.name === "t")!.execute({}, { sessionID: "s" })
    assert.equal(typeof seen.ask, "function")
    assert.equal(seen.askUser, undefined)
  })

  it("has a stable id", () => {
    assert.equal(PLUGIN_ID, "claude-accounts")
  })
})
