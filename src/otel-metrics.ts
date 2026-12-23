/**
 * OTLP metrics for dashboards and alerts: token usage, request duration, cost and tool calls.
 *
 * Traces answer "what happened in this session"; metrics answer "how much, by model".
 * So a metric point carries only bounded attributes (model, provider, operation, error class,
 * agent, tool name): never a session, conversation or call id, a title or any text, which
 * would make one series per session. Posted through the trace Exporter, so it shares the
 * endpoint, headers and spool; points are summed per batch into delta data points.
 */
import { mcpServer, type Attr, type UsageTokens } from "./otel.ts"

export type Point = {
  name: (typeof METRICS)[number]
  value: number
  at: number
  attrs: Record<string, Attr>
}

export const METRICS = [
  "gen_ai.client.token.usage",
  "gen_ai.client.operation.duration",
  "agent.cost.usd",
  "opencode.tool.calls",
] as const

const KIND: Record<Point["name"], { unit: string; histogram?: true }> = {
  "gen_ai.client.token.usage": { unit: "{token}" },
  "gen_ai.client.operation.duration": { unit: "s", histogram: true },
  "agent.cost.usd": { unit: "USD" },
  "opencode.tool.calls": { unit: "{call}" },
}

/** The points of one model request. */
export function modelMetrics(a: {
  model: string
  agent?: string
  status: number
  usage: UsageTokens | null
  cost?: number
  seconds: number
  at: number
}): Point[] {
  const attrs = {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "anthropic",
    "gen_ai.request.model": a.model,
    "opencode.agent": a.agent,
  }
  const p = (name: Point["name"], value: number, extra = {}): Point => ({
    name,
    value,
    at: a.at,
    attrs: { ...attrs, ...extra },
  })
  const u = a.usage
  return [
    p("gen_ai.client.operation.duration", a.seconds, {
      "error.type": a.status >= 400 ? String(a.status) : undefined,
    }),
    ...(u
      ? (
          [
            ["input", u.input],
            ["output", u.output],
            ["cache_read", u.cacheRead],
            ["cache_creation", u.cacheWrite + u.cacheWrite1h],
          ] as const
        ).map(([t, n]) =>
          p("gen_ai.client.token.usage", n, { "gen_ai.token.type": t }),
        )
      : []),
    ...(a.cost !== undefined ? [p("agent.cost.usd", a.cost)] : []),
  ]
}

/** One tool call; an MCP tool is named by its server only, so a series per tool stays bounded. */
export function toolMetric(a: {
  tool: string
  ok: boolean
  at: number
}): Point {
  const server = mcpServer(a.tool)
  return {
    name: "opencode.tool.calls",
    value: 1,
    at: a.at,
    attrs: {
      "gen_ai.tool.name": server ? `mcp/${server}` : a.tool,
      outcome: a.ok ? "ok" : "error",
    },
  }
}

const otlpAttrs = (attrs: Record<string, Attr>) =>
  Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([key, v]) => ({ key, value: { stringValue: String(v) } }))

/** The OTLP/JSON body for a batch: one delta data point per metric and attribute set. */
export function encodeMetrics(points: readonly Point[]): object {
  const groups = new Map<
    string,
    { p: Point; sum: number; count: number; from: number; to: number }
  >()
  for (const p of points) {
    const k = JSON.stringify([p.name, otlpAttrs(p.attrs)])
    const g = groups.get(k)
    if (!g) groups.set(k, { p, sum: p.value, count: 1, from: p.at, to: p.at })
    else {
      g.sum += p.value
      g.count++
      g.from = Math.min(g.from, p.at)
      g.to = Math.max(g.to, p.at)
    }
  }
  const metrics = METRICS.map((name) => {
    const dataPoints = [...groups.values()]
      .filter((g) => g.p.name === name)
      .map((g) => ({
        attributes: otlpAttrs(g.p.attrs),
        startTimeUnixNano: `${Math.round(g.from)}000000`,
        timeUnixNano: `${Math.round(g.to)}000000`,
        ...(KIND[name].histogram
          ? { count: String(g.count), sum: g.sum }
          : { asDouble: g.sum }),
      }))
    if (!dataPoints.length) return undefined
    const { unit, histogram } = KIND[name]
    return {
      name,
      unit,
      ...(histogram
        ? { histogram: { dataPoints, aggregationTemporality: 1 } }
        : {
            sum: { dataPoints, aggregationTemporality: 1, isMonotonic: true },
          }),
    }
  }).filter(Boolean)
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "opencode" } },
          ],
        },
        scopeMetrics: [
          { scope: { name: "opencode-claude-accounts" }, metrics },
        ],
      },
    ],
  }
}
