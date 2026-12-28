/**
 * Model per task: the known model ids, the per-session child overrides the
 * `claude_child_model` tool records, and the rows of the TUI Models page.
 * `agentModels` + `pinAgentModel` stay the only thing that rewrites a request.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"

import type { AccountQuota } from "./balance/quota.ts"
import { dataFile } from "./paths.ts"
import { priceOf } from "./prices.ts"

/** `scripts/check-prices.ts` checks each against the pricing page every day. */
export const MODELS = [
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
]

export const QUICK_KINDS = [
  "log_summary",
  "commit_message",
  "pr_description",
  "web_summary",
] as const
export type QuickKind = (typeof QUICK_KINDS)[number]

export const DEFAULT_QUICK_MODEL = "claude-haiku-5-5"
export const QUICK_AGENT = "quick_task"
export const STEP_UP_ACTION = "claude_model_step_up"

export const isModel = (id: string): boolean => MODELS.includes(id)
export const isQuickKind = (k: string): k is QuickKind =>
  (QUICK_KINDS as readonly string[]).includes(k)

const cost = (model: string): number => {
  const p = priceOf(model)
  return p ? p.input + p.output : Infinity
}

/** With no current row, only the cheapest price is certainly not a step up. */
export function isStepUp(from: string | undefined, to: string): boolean {
  // Without a price for the current model, nothing can be shown to be cheaper.
  if (from && !priceOf(from)) return true
  return cost(to) > (from ? cost(from) : Math.min(...MODELS.map(cost)))
}

/** The included allowance is gone, so anything served now is paid credit. */
export function includedSpent(
  q: AccountQuota | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  return [q?.fiveHour, q?.sevenDay].some(
    (w) =>
      !!w &&
      (w.resetsAt === undefined || w.resetsAt > nowSec) &&
      (w.utilization >= 1 || w.status === "rejected"),
  )
}

export type Step = {
  at: string
  session: string
  agent: string
  model: string
  from?: string
  up: boolean
  how: "alone" | "user approved" | "two failed checks"
  reason: string
  failedRuns?: string[]
}

export function readSteps(path = dataFile("model-steps.jsonl")): Step[] {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  return text.split("\n").flatMap((line) => {
    try {
      const s = JSON.parse(line) as Step
      return s.session && s.agent && isModel(s.model) ? [s] : []
    } catch {
      return []
    }
  })
}

export function recordStep(
  step: Step,
  path = dataFile("model-steps.jsonl"),
): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(step)}\n`, { mode: 0o600 })
}

/** Steps up after `since` that nobody was asked about. */
export function unaskedSteps(steps: readonly Step[], since: string): Step[] {
  return steps.filter(
    (s) => s.up && s.how === "two failed checks" && s.at > since,
  )
}

/** The pins for a child of `parent`: the table, under what `parent` set. */
export function pinsFor(
  pins: Readonly<Record<string, string>>,
  parent: string | undefined,
  path?: string,
): Readonly<Record<string, string>> {
  if (!parent) return pins
  const own = readSteps(path).filter((s) => s.session === parent)
  if (!own.length) return pins
  return { ...pins, ...Object.fromEntries(own.map((s) => [s.agent, s.model])) }
}

export type ModelRow = {
  title: string
  value: string
  description: string
  category: string
}

const rowText = (model: string | undefined): string => {
  if (!model) return "agent's own model"
  return priceOf(model)
    ? model
    : `${model} (no known price: any change needs approval)`
}

export function modelRows(
  cfg: {
    agentModels: Record<string, string>
    quickTaskModels: Record<string, string>
  },
  agents: readonly string[],
  steps: readonly Step[],
): ModelRow[] {
  const names = [...new Set([...agents, ...Object.keys(cfg.agentModels)])]
  return [
    ...names.sort().map((a) => ({
      title: a,
      value: `agentModels:${a}`,
      description: rowText(cfg.agentModels[a]),
      category: "Agents",
    })),
    ...QUICK_KINDS.map((k) => ({
      title: k,
      value: `quickTaskModels:${k}`,
      description: cfg.quickTaskModels[k] ?? DEFAULT_QUICK_MODEL,
      category: "quick_task",
    })),
    ...steps
      .filter((s) => s.up)
      .slice(-10)
      .reverse()
      .map((s) => ({
        title: `${s.agent}: ${s.from ?? "own model"} → ${s.model}`,
        value: "",
        description: `${s.at.slice(0, 16)} ${s.how}: ${s.reason}${s.failedRuns ? ` (${s.failedRuns.join(", ")})` : ""}`,
        category: "Steps up",
      })),
  ]
}
