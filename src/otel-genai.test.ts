import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import {
  encode,
  modelCallAttrs,
  sessionAttrs,
  toolCallAttrs,
  type Attr,
} from "./otel.ts"

// testdata/ holds copies of the switchboard's genai part of the telemetry catalogue and its
// shared fixtures (contracts/observability/ there); a rename upstream shows here as a red test.
const read = (f: string) =>
  JSON.parse(readFileSync(new URL(`./testdata/${f}`, import.meta.url), "utf8"))
const contract = read("genai-contract.json") as {
  forbidden: string[]
  spans: { kind: string; required: string[]; attrs: string[] }[]
}
const fixtures = read("genai-fixtures.json") as {
  name: string
  kind: string
  attrs: Record<string, unknown>
  violations: string[]
}[]

/** The violations of an attribute set, as the switchboard's Catalogue.CheckGenAI lists them. */
function check(
  kind: string,
  attrs: Record<string, unknown>,
  only?: RegExp,
): string[] {
  const def = contract.spans.find((s) => s.kind === kind)
  if (!def) return [`kind:${kind}`]
  const out: string[] = []
  for (const k of Object.keys(attrs)) {
    if (contract.forbidden.includes(k)) out.push(`content:${k}`)
    else if ((!only || only.test(k)) && !def.attrs.includes(k))
      out.push(`unlisted:${k}`)
  }
  for (const k of def.required) if (!(k in attrs)) out.push(`missing:${k}`)
  return out.sort()
}

describe("the checker agrees with the shared fixtures", () => {
  for (const f of fixtures)
    it(f.name, () => assert.deepEqual(check(f.kind, f.attrs), f.violations))
})

// Keys outside these namespaces are the plugin's own (claude_accounts.*, opencode.*, http.*, ...).
const OWN = /^(gen_ai\.|agent\.|error\.)/

const usage = {
  input: 1200,
  output: 300,
  cacheRead: 800,
  cacheWrite: 50,
  cacheWrite1h: 10,
}

describe("a model call span", () => {
  it("stays inside the contract", () => {
    const a = modelCallAttrs({
      model: "claude-sonnet-x",
      session: "ses_1",
      usage,
      cost: 0.0123,
    })
    assert.deepEqual(check("model_call", a, OWN), [])
    assert.equal(a["gen_ai.operation.name"], "chat")
    assert.equal(a["gen_ai.provider.name"], "anthropic")
    assert.equal(a["gen_ai.conversation.id"], "ses_1")
    assert.equal(a["gen_ai.usage.cache_read.input_tokens"], 800)
    assert.equal(a["gen_ai.usage.cache_write.input_tokens"], 60)
    assert.equal(a["agent.cost.usd"], 0.0123)
  })

  it("has no cost key when the cost is unknown and no usage key without usage", () => {
    const a = modelCallAttrs({ model: "m", usage: null })
    assert.deepEqual(check("model_call", a, OWN), [])
    assert.equal(a["agent.cost.usd"], undefined)
    assert.equal(a["gen_ai.usage.input_tokens"], undefined)
  })

  it("leaves out the old names", () => {
    const a = modelCallAttrs({ model: "m", usage, cost: 1 })
    for (const old of [
      "gen_ai.system",
      "gen_ai.usage.cache_read_tokens",
      "gen_ai.usage.cache_write_tokens",
    ])
      assert.ok(!(old in a), old)
    assert.ok(!("claude_accounts.cost_usd" in a))
  })
})

describe("a tool call span", () => {
  it("stays inside the contract", () => {
    const a = toolCallAttrs({
      tool: "bash",
      callID: "call_1",
      session: "ses_1",
    })
    assert.deepEqual(check("tool_call", a, OWN), [])
    assert.equal(a["gen_ai.operation.name"], "execute_tool")
  })
})

describe("no span carries content", () => {
  it("holds for every key the two builders can produce", () => {
    const keys = new Set([
      ...Object.keys(
        modelCallAttrs({ model: "m", session: "s", usage, cost: 1 }),
      ),
      ...Object.keys(toolCallAttrs({ tool: "t", callID: "c", session: "s" })),
    ])
    for (const k of keys) assert.ok(!contract.forbidden.includes(k), k)
  })
})

describe("TRACEPARENT", () => {
  const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
  const span = (over = {}) => ({
    name: "chat m",
    session: "ses_a",
    start: 1,
    end: 2,
    attrs: {} as Record<string, Attr>,
    ...over,
  })

  it("puts the spans of a session under the job's trace and span", () => {
    const body = encode(
      [span(), span({ parentId: "1111111111111111" })],
      "x",
      tp,
    ) as any
    const [a, b] = body.resourceSpans[0].scopeSpans[0].spans
    assert.equal(a.traceId, "0af7651916cd43dd8448eb211c80319c")
    assert.equal(b.traceId, a.traceId)
    assert.equal(a.parentSpanId, "b7ad6b7169203331")
    assert.equal(b.parentSpanId, "1111111111111111")
  })

  it("falls back to the session trace when the value is malformed or all zero", () => {
    for (const bad of [
      "",
      "garbage",
      "00-" + "0".repeat(32) + "-b7ad6b7169203331-01",
    ]) {
      const a = (encode([span()], "x", bad) as any).resourceSpans[0]
        .scopeSpans[0].spans[0]
      assert.match(a.traceId, /^[0-9a-f]{32}$/)
      assert.notEqual(a.traceId, "0af7651916cd43dd8448eb211c80319c")
      assert.equal(a.parentSpanId, undefined)
    }
  })
})

describe("session attributes", () => {
  const meta = {
    title: "fix the login bug in secret.ts",
    parent: "ses_p",
    agent: "build",
  }
  it("leave out the title, derived from the prompt, unless asked", () => {
    const a = sessionAttrs(meta)
    assert.equal(a["opencode.session.title"], undefined)
    assert.equal(a["opencode.session.parent"], "ses_p")
    assert.equal(a["opencode.agent"], "build")
    assert.equal(sessionAttrs(meta, true)["opencode.session.title"], meta.title)
  })

  it("no span value carries message text, tool arguments or the title", () => {
    const values = Object.values({
      ...sessionAttrs(meta),
      ...modelCallAttrs({ model: "m", session: "s", usage, cost: 1 }),
      ...toolCallAttrs({ tool: "bash", callID: "c", session: "s" }),
    })
    for (const v of values)
      assert.ok(!String(v).includes("secret.ts"), String(v))
  })
})
