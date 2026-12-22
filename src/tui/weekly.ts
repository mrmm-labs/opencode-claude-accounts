/**
 * The 7d window in the burn and capacity tools. The 5h simulation stops at the
 * next 5h reset, at most five hours out, which says nothing about a week that
 * is 93% spent: the pool can be fine for the next five hours and dry by the
 * morning. This runs the same `simulate` out to the weekly reset, on a coarser
 * clock (a week at the 5-minute step is 2016 steps a scenario).
 *
 * Pure. burn.ts builds the slots and factors and decides what "ours" is.
 */
import { simulate, STEP_S, type Slot } from "./forecast.ts"

export const WEEK_STEP_S = 3600
const WEEK_S = 7 * 86_400
const MIN_HORIZON_S = 3600

/** The latest weekly reset among the slots, no sooner than an hour and no later than a week. */
export function weekHorizon(slots: Slot[], now: number): number {
  const resets = slots.flatMap((s) => (s.resetsAt ? [s.resetsAt] : []))
  return Math.min(
    now + WEEK_S,
    Math.max(now + MIN_HORIZON_S, resets.length ? Math.max(...resets) : 0),
  )
}

/**
 * Per scenario, when no account has weekly room left (Infinity: it lasts to
 * `horizon`). `ours` is the pool's own weekly pace per hour; `burst` is the
 * extra pace of agents that run only until `burst.until`.
 */
export function weekExhaust(
  slots: Slot[],
  ours: number,
  factors: number[],
  now: number,
  horizon: number,
  burst?: { pace: number; until: number },
): number[] {
  const perStep = WEEK_STEP_S / STEP_S
  return factors.map(
    (f) =>
      simulate(
        slots.map((s) => ({
          ...s,
          outsidePerStep: (s.outsidePerStep ?? 0) * perStep * f,
        })),
        ours * f,
        now,
        horizon,
        undefined,
        { stepS: WEEK_STEP_S, ...(burst ? { burst } : {}) },
      ) ?? Infinity,
  )
}

export type WeeklyAccount = {
  account: string
  /** Share of the weekly window used, 0..1. */
  used: number
  ceiling: number
  /** Unix seconds the weekly window turns over, when known. */
  resetsAt?: number
  /** Our attributed weekly burn against this account, share of its window per hour. */
  ratePerHour: number
  /** Unix seconds this account alone runs out at its attributed plus outside rate; undefined when it lasts to its reset. */
  runsOutAt?: number
}

/** One account's weekly line: where it stands and, at the rates given, when it runs out. */
export function weeklyAccount(
  slot: Slot,
  account: string,
  ratePerHour: number,
  outsidePerHour: number,
  now: number,
): WeeklyAccount {
  const ceiling = slot.ceiling ?? 1
  const perHour = ratePerHour + outsidePerHour
  const left = ceiling - slot.used
  const at =
    left <= 0 ? now : perHour > 0 ? now + (left / perHour) * 3600 : undefined
  return {
    account,
    used: slot.used,
    ceiling,
    ...(slot.resetsAt !== undefined ? { resetsAt: slot.resetsAt } : {}),
    ratePerHour,
    ...(at !== undefined && (slot.resetsAt === undefined || at < slot.resetsAt)
      ? { runsOutAt: at }
      : {}),
  }
}
