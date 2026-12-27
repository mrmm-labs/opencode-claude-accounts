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
  "opencode.compactions",
] as const

const KIND: Record<Point["name"], { unit: string; histogram?: true }> = {
  "gen_ai.client.token.usage": { unit: "{token}" },
  "gen_ai.client.operation.duration": { unit: "s", histogram: true },
  "agent.cost.usd": { unit: "USD" },
  "opencode.tool.calls": { unit: "{call}" },
  "opencode.compactions": { unit: "{compaction}" },
}

/**
 * The lane of a session family, from `otel.lanes` by root session id. Only names from the config become a
 * label, so the number of series stays bounded; nothing configured means no label at all.
 */
export function laneOf(
  root: string | undefined,
  lanes: Record<string, string> | undefined,
): string | undefined {
  if (!lanes) return undefined
  return (root && Object.hasOwn(lanes, root) && lanes[root]) || "other"
}

/** The points of one model request. */
export function modelMetrics(a: {
  model: string
  agent?: string
  lane?: string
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
    "opencode.lane": a.lane,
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
            ["cache_creation_5m", u.cacheWrite],
            ["cache_creation_1h", u.cacheWrite1h],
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

/** One context summary started, also one written in the background. */
export function compactionMetric(a: {
  agent?: string
  lane?: string
  at: number
}): Point {
  return {
    name: "opencode.compactions",
    value: 1,
    at: a.at,
    attrs: { "opencode.agent": a.agent, "opencode.lane": a.lane },
  }
}

const otlpAttrs = (attrs: Record<string, Attr>) =>
  Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([key, v]) => ({ key, value: { stringValue: String(v) } }))

/** Duration bucket bounds in seconds; without buckets histogram_quantile has only +Inf. */
export const DURATION_BOUNDS = [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300]

/** OTLP per-bucket (not cumulative) counts: bucket i holds (bounds[i-1], bounds[i]]. */
const bucketCounts = (values: number[]): string[] => {
  const n = Array<number>(DURATION_BOUNDS.length + 1).fill(0)
  for (const v of values) {
    const i = DURATION_BOUNDS.findIndex((b) => v <= b)
    n[i < 0 ? DURATION_BOUNDS.length : i]!++
  }
  return n.map(String)
}

/** The OTLP/JSON body for a batch: one delta data point per metric and attribute set. */
export function encodeMetrics(
  points: readonly Point[],
  { serviceName = "opencode" }: { serviceName?: string } = {},
): object {
  const groups = new Map<
    string,
    {
      p: Point
      sum: number
      count: number
      from: number
      to: number
      values: number[]
    }
  >()
  for (const p of points) {
    const k = JSON.stringify([p.name, otlpAttrs(p.attrs)])
    const g = groups.get(k)
    if (!g)
      groups.set(k, {
        p,
        sum: p.value,
        count: 1,
        from: p.at,
        to: p.at,
        values: [p.value],
      })
    else {
      g.sum += p.value
      g.count++
      g.values.push(p.value)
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
          ? {
              count: String(g.count),
              sum: g.sum,
              explicitBounds: DURATION_BOUNDS,
              bucketCounts: bucketCounts(g.values),
            }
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
            { key: "service.name", value: { stringValue: serviceName } },
          ],
        },
        scopeMetrics: [
          { scope: { name: "opencode-claude-accounts" }, metrics },
        ],
      },
    ],
  }
}
