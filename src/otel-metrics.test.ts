import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { encode, Exporter, resourceAttributes, type Span } from "./otel.ts"
import {
  compactionMetric,
  encodeMetrics,
  laneOf,
  METRICS,
  modelMetrics,
  toolMetric,
  type Point,
} from "./otel-metrics.ts"

const usage = {
  input: 100,
  output: 20,
  cacheRead: 300,
  cacheWrite: 5,
  cacheWrite1h: 1,
}
const points = (): Point[] => [
  ...modelMetrics({
    model: "claude-sonnet-x",
    agent: "build",
    status: 200,
    usage,
    cost: 0.01,
    seconds: 2.5,
    at: 1000,
  }),
  ...modelMetrics({
    model: "claude-sonnet-x",
    agent: "build",
    status: 429,
    usage: null,
    seconds: 0.2,
    at: 2000,
  }),
  toolMetric({ tool: "github_list_issues", ok: true, at: 3000 }),
  toolMetric({ tool: "bash", ok: false, at: 3000 }),
  compactionMetric({ agent: "build", lane: "alpha", at: 4000 }),
]

describe("metric points", () => {
  it("carry token counts by type, duration, cost and tool calls", () => {
    const p = points()
    const tokens = p.filter((x) => x.name === "gen_ai.client.token.usage")
    assert.deepEqual(
      tokens.map((x) => [x.attrs["gen_ai.token.type"], x.value]),
      [
        ["input", 100],
        ["output", 20],
        ["cache_read", 300],
        ["cache_creation_5m", 5],
        ["cache_creation_1h", 1],
      ],
    )
    const dur = p.filter((x) => x.name === "gen_ai.client.operation.duration")
    assert.equal(dur.length, 2)
    assert.equal(dur[1]?.attrs["error.type"], "429")
    assert.equal(p.find((x) => x.name === "agent.cost.usd")?.value, 0.01)
    const tools = p.filter((x) => x.name === "opencode.tool.calls")
    assert.deepEqual(
      tools.map((x) => [x.attrs["gen_ai.tool.name"], x.attrs.outcome]),
      [
        ["mcp/github", "ok"],
        ["bash", "error"],
      ],
    )
  })

  it("carry the lane of the root session, by configured names only", () => {
    const lanes = { ses_root: "alpha" }
    assert.equal(laneOf("ses_root", lanes), "alpha")
    assert.equal(laneOf("ses_unknown", lanes), "other")
    assert.equal(laneOf("constructor", lanes), "other")
    assert.equal(laneOf(undefined, lanes), "other")
    assert.equal(laneOf("ses_root", undefined), undefined)
    const p = modelMetrics({
      model: "m",
      lane: "alpha",
      status: 200,
      usage,
      cost: 1,
      seconds: 1,
      at: 1,
    })
    assert.ok(p.every((x) => x.attrs["opencode.lane"] === "alpha"))
  })

  it("never carry an unbounded attribute (cardinality guard)", () => {
    for (const x of points())
      for (const k of Object.keys(x.attrs))
        assert.doesNotMatch(
          k,
          /session|conversation|call.id|title|prompt|content/,
          `${x.name} ${k}`,
        )
  })
})

describe("encodeMetrics", () => {
  it("adds up points with the same attributes into one delta point", () => {
    const body = encodeMetrics([...points(), ...points()]) as any
    const ms = body.resourceMetrics[0].scopeMetrics[0].metrics as any[]
    assert.deepEqual(ms.map((m) => m.name).sort(), [...METRICS].sort())
    const dur = ms.find((m) => m.name === "gen_ai.client.operation.duration")
    assert.equal(dur.unit, "s")
    assert.equal(dur.histogram.aggregationTemporality, 1)
    const ok = dur.histogram.dataPoints.find(
      (d: any) => !d.attributes.some((a: any) => a.key === "error.type"),
    )
    assert.equal(ok.count, "2")
    assert.equal(ok.sum, 5)
    const tok = ms.find((m) => m.name === "gen_ai.client.token.usage")
    assert.equal(tok.unit, "{token}")
    assert.equal(tok.sum.isMonotonic, true)
    const input = tok.sum.dataPoints.find((d: any) =>
      d.attributes.some((a: any) => a.value.stringValue === "input"),
    )
    assert.equal(input.asDouble, 200)
  })

  it("is posted to /v1/metrics by the shared exporter", async () => {
    const urls: string[] = []
    const ex = new Exporter<Point>(
      () => ({ endpoint: "http://otel.example.com:4318" }),
      async (u: string) => void urls.push(u),
      60_000,
      undefined,
      { path: "/v1/metrics", encode: encodeMetrics },
    )
    for (const p of points()) ex.add(p)
    await ex.flush()
    assert.deepEqual(urls, ["http://otel.example.com:4318/v1/metrics"])
  })
})

describe("duration histogram buckets", () => {
  const dur = (values: number[]) => {
    const pts = values.flatMap((seconds, i) =>
      modelMetrics({ model: "m", status: 200, usage: null, seconds, at: i }),
    )
    const body = encodeMetrics(pts) as any
    return body.resourceMetrics[0].scopeMetrics[0].metrics.find(
      (m: any) => m.name === "gen_ai.client.operation.duration",
    ).histogram.dataPoints[0]
  }

  it("carries explicit bounds and per-bucket counts", () => {
    const d = dur([0.1, 3, 400])
    assert.equal(d.explicitBounds.length + 1, d.bucketCounts.length)
    assert.equal(
      d.bucketCounts.reduce((a: number, n: string) => a + Number(n), 0),
      Number(d.count),
    )
    const i = d.explicitBounds.indexOf(5)
    assert.equal(d.explicitBounds[i - 1], 2)
    assert.equal(d.bucketCounts[i], "1")
    assert.equal(d.bucketCounts.at(-1), "1")
    assert.equal(d.bucketCounts[0], "1")
  })
})

describe("resource attributes", () => {
  const read = (env?: string) =>
    Object.fromEntries(
      resourceAttributes("svc", env).map((a) => [a.key, a.value.stringValue]),
    )

  it("adds the pairs of OTEL_RESOURCE_ATTRIBUTES to the configured service name", () => {
    assert.deepEqual(read("host.name=mac, agent.role=interactive,"), {
      "service.name": "svc",
      "host.name": "mac",
      "agent.role": "interactive",
    })
    assert.deepEqual(read("service.name=other"), { "service.name": "svc" })
    assert.deepEqual(read(""), { "service.name": "svc" })
  })

  it("ignores a malformed value as a whole", () => {
    for (const bad of ["host.name=mac,oops", "=x", "host.name=%zz", "a=b,%=c"])
      assert.deepEqual(read(bad), { "service.name": "svc" }, bad)
  })

  it("returns any percent-encoded value unchanged", () => {
    for (let c = 1; c < 0x3000; c++) {
      const value = `a${String.fromCharCode(c)}b`
      assert.equal(read(`k=${encodeURIComponent(value)}`).k, value)
    }
  })

  it("is sent on spans and on metrics", () => {
    const before = process.env.OTEL_RESOURCE_ATTRIBUTES
    process.env.OTEL_RESOURCE_ATTRIBUTES = "host.name=mac"
    try {
      const want = resourceAttributes("opencode", "host.name=mac")
      const span = {
        session: "s",
        name: "n",
        start: 1,
        end: 2,
        ok: true,
        attrs: {},
      } as unknown as Span
      const spans = encode([span]) as any
      const metrics = encodeMetrics([
        { name: "agent.cost.usd", value: 1, at: 1, attrs: {} },
      ]) as any
      assert.deepEqual(spans.resourceSpans[0].resource.attributes, want)
      assert.deepEqual(metrics.resourceMetrics[0].resource.attributes, want)
    } finally {
      if (before === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES
      else process.env.OTEL_RESOURCE_ATTRIBUTES = before
    }
  })
})
