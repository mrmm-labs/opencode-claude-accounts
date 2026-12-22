import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { readUsage } from "../balance/index.ts"
import {
  blockFactors,
  burnReport,
  familyOf,
  formatBurn,
  holt,
  holtAhead,
  learnAttribution,
  parentMap,
  rng,
  rootOf,
  sessionStats,
  toReqs,
  treeOf,
  trendOf,
  type Inputs,
  type Req,
} from "./burn.ts"

const NOW_S = 1_800_000_000
const NOW = NOW_S * 1000
const MIN = 60_000

/** A pool of one account whose gauge rises with what our sessions send. */
export function world(
  opts: { rate?: number; sessions?: boolean } = {},
): Inputs {
  const rate = opts.rate ?? 0.1 // 5h share per hour, in total
  const reqs: Req[] = []
  const pace = []
  for (let i = 72; i >= 0; i--) {
    const at = NOW - i * 5 * MIN
    pace.push({
      account: "a",
      at,
      u5: 0.05 + (72 - i) * (rate / 12),
      u7: 0.1 + (72 - i) * (rate / 60),
    })
    const base = {
      at,
      account: "a",
      model: "claude-sonnet-4",
      input: 10,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.1 + (i % 3) * 0.02,
    }
    reqs.push({ ...base, session: "root", u5: 0.05 + (72 - i) * (rate / 12) })
    if (opts.sessions && i < 20)
      reqs.push({ ...base, session: "child", parent: "root", agent: "general" })
  }
  return {
    nowMs: NOW,
    reqs,
    pace,
    quota: {
      a: {
        fiveHour: { utilization: 0.3, resetsAt: NOW_S + 3 * 3600 },
        sevenDay: { utilization: 0.2, resetsAt: NOW_S + 4 * 86400 },
      },
    } as never,
    accounts: ["a"],
    work: [],
  }
}

/**
 * Two accounts near the weekly limit, as in the field: a 7d gauge that moves in
 * 1% steps, eight days of compact samples carrying tokens, and a request log of
 * two hours in which the 7d reading never moves.
 */
export function weeklyWorld(
  opts: { u7a?: number; u7b?: number; sessions?: boolean } = {},
): Inputs {
  const HOUR = 60 * MIN
  const u7a = opts.u7a ?? 0.93
  const u7b = opts.u7b ?? 1
  const perHour = 0.003
  const hours = 8 * 24
  const pace = []
  for (const [account, end] of [
    ["a", u7a],
    ["b", u7b],
  ] as const) {
    for (let i = hours; i >= 0; i--) {
      const raw = Math.min(end, end - i * perHour)
      pace.push({
        account,
        at: NOW - i * HOUR,
        reqs: 12,
        input: 0,
        output: 0,
        cacheRead: 2_000_000,
        cacheWrite: 0,
        u5: 0.1,
        u7: Math.floor(raw * 100 + 1e-9) / 100,
      })
    }
  }
  const reqs: Req[] = []
  for (let i = 23; i >= 0; i--)
    for (const account of ["a", "b"])
      reqs.push({
        at: NOW - i * 5 * MIN,
        account,
        model: "claude-sonnet-4",
        session: account === "a" ? "root" : "other",
        ...(opts.sessions && account === "a" && i < 12
          ? { session: "kid", parent: "root", agent: "general" }
          : {}),
        input: 0,
        output: 0,
        cacheRead: 166_667,
        cacheWrite: 0,
        cost: 0.05,
        u5: 0.1 + (23 - i) * 0.004,
        u7: account === "a" ? u7a : u7b,
      })
  return {
    nowMs: NOW,
    reqs,
    pace,
    quota: {
      a: {
        fiveHour: { utilization: 0.1, resetsAt: NOW_S + 3 * 3600 },
        sevenDay: { utilization: u7a, resetsAt: NOW_S + 2 * 86400 },
      },
      b: {
        fiveHour: { utilization: 0.1, resetsAt: NOW_S + 3 * 3600 },
        sevenDay: { utilization: u7b, resetsAt: NOW_S + 3 * 86400 },
      },
    } as never,
    accounts: ["a", "b"],
    work: [],
  }
}

const row = (session: string | undefined, over: object = {}) => ({
  kind: "request" as const,
  timestamp: "",
  created_at: NOW,
  account: "a",
  model: "claude-sonnet-4",
  status: 200,
  duration_ms: 1,
  input: 100,
  output: 50,
  ...(session ? { session } : {}),
  ...over,
})

describe("attribution", () => {
  it("reads a parent from the rows and walks to the root", () => {
    const reqs = toReqs([
      row("root"),
      row("kid", { parent: "root" }),
      row("grand", { parent: "kid" }),
    ])
    const parents = parentMap(reqs)
    assert.equal(rootOf("grand", parents), "root")
    assert.deepEqual([...treeOf("root", parents, true)].sort(), [
      "grand",
      "kid",
      "root",
    ])
    assert.deepEqual([...treeOf("root", parents, false)], ["root"])
  })

  it("old rows without a session or parent are never a subagent", () => {
    const reqs = toReqs([row(undefined), row(undefined)])
    assert.equal(parentMap(reqs).size, 0)
    assert.equal(reqs[0]!.session, undefined)
  })

  it("counts the subtree only when asked", () => {
    const inp = world({ sessions: true })
    const att = learnAttribution(inp.reqs)
    const parents = parentMap(inp.reqs)
    const all = sessionStats(inp.reqs, treeOf("root", parents, true), att)
    const only = sessionStats(inp.reqs, treeOf("root", parents, false), att)
    assert.equal(all.sessions, 2)
    assert.equal(only.sessions, 1)
    assert.ok(all.input > only.input)
  })

  it("families", () => {
    assert.equal(familyOf("claude-opus-5-5"), "opus")
    assert.equal(familyOf("claude-sonnet-4"), "sonnet")
    assert.equal(familyOf("claude-haiku-3"), "haiku")
    assert.equal(familyOf("mystery"), "other")
  })
})

describe("Holt and the bootstrap", () => {
  it("a constant series has no trend and reads as itself", () => {
    const s = holt(Array.from({ length: 36 }, () => 0.2))
    assert.ok(Math.abs(s.level - 0.2) < 1e-9)
    assert.ok(Math.abs(holtAhead(s) - 0.2) < 1e-9)
  })

  it("a ramp reads above its last level, never below zero", () => {
    const up = holt(Array.from({ length: 36 }, (_, i) => i * 0.01))
    assert.ok(holtAhead(up) > up.level)
    const down = holt(
      Array.from({ length: 36 }, (_, i) => Math.max(0, 0.2 - i * 0.02)),
    )
    assert.ok(holtAhead(down) >= 0)
  })

  it("the same seed gives the same draws, another seed does not", () => {
    const a = rng(7)
    const b = rng(7)
    assert.deepEqual([a(), a(), a()], [b(), b(), b()])
    assert.notEqual(rng(8)(), rng(7)())
  })

  it("block factors are deterministic and centred near 1", () => {
    const y = Array.from({ length: 36 }, (_, i) => 0.1 + (i % 6) * 0.02)
    const f1 = blockFactors(y, 12)
    assert.deepEqual(f1, blockFactors(y, 12))
    const mean = f1.reduce((a, b) => a + b, 0) / f1.length
    assert.ok(mean > 0.9 && mean < 1.1, `mean ${mean}`)
  })

  it("an empty or idle series gives neutral factors", () => {
    assert.ok(blockFactors([], 6).every((x) => x === 1))
    assert.ok(blockFactors(Array(36).fill(0), 6).every((x) => x === 1))
  })
})

describe("trendOf", () => {
  const mk = (prev: number, last: number) => [
    prev,
    prev,
    prev,
    last,
    last,
    last,
  ]
  it("rising, falling and flat by sign and the 10% band", () => {
    assert.equal(trendOf(mk(1, 1.5)).dir, "rising")
    assert.ok(trendOf(mk(1, 1.5)).pct! > 0)
    assert.equal(trendOf(mk(1, 0.5)).dir, "falling")
    assert.ok(trendOf(mk(1, 0.5)).pct! < 0)
    assert.equal(trendOf(mk(1, 1.05)).dir, "flat")
  })
  it("from nothing to something is rising, nothing to nothing is flat", () => {
    assert.equal(trendOf(mk(0, 1)).dir, "rising")
    assert.equal(trendOf(mk(0, 0)).dir, "flat")
  })
})

describe("burnReport", () => {
  it("is identical on identical data", () => {
    const inp = world({ sessions: true })
    const a = burnReport(inp, { session: "root" })
    const b = burnReport(inp, { session: "root" })
    assert.deepEqual(a, b)
    assert.ok(a.stats!.requests > 0)
  })

  it("scope all lists roots with their subtree counts", () => {
    const r = burnReport(world({ sessions: true }), {
      scope: "all",
      activeMin: 60,
    })
    const root = r.roots!.find((x) => x.root === "root")!
    assert.equal(root.sessions, 2)
    assert.equal(root.subagents, 1)
  })

  it("scope all sees sessions two processes appended to one log", () => {
    const dir = mkdtempSync(join(tmpdir(), "cauth-burn-"))
    const file = join(dir, "usage.jsonl")
    const usage = new URL("../balance/usage.ts", import.meta.url).href
    const child = (session: string, parent: string) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "-e",
          `import { recordRequest } from "${usage}"
for (let i = 0; i < 40; i++) recordRequest({ account: "a", model: "claude-sonnet-4", status: 200, duration_ms: 1, input: 10, output: 10, session: "${session}"${parent ? `, parent: "${parent}"` : ""} }, "${file}")`,
        ],
        { encoding: "utf-8" },
      )
    for (const [s, p] of [
      ["proc1-root", ""],
      ["proc2-root", ""],
      ["proc2-kid", "proc2-root"],
    ] as const) {
      const r = child(s, p)
      assert.equal(r.status, 0, r.stderr)
    }
    const events = readUsage(0, file)
    assert.equal(events.length, 120)
    const inp = {
      ...world(),
      reqs: toReqs(events).map((x) => ({ ...x, at: NOW })),
    }
    const r = burnReport(inp, { scope: "all", activeMin: 5 })
    assert.deepEqual(r.roots!.map((x) => x.root).sort(), [
      "proc1-root",
      "proc2-root",
    ])
    assert.equal(r.roots!.find((x) => x.root === "proc2-root")!.subagents, 1)
  })
})

describe("weekly attribution", () => {
  it("learns a 7d ratio from long samples when the request log shows no rise", () => {
    const inp = weeklyWorld()
    const att = learnAttribution(inp.reqs, inp.pace)
    const k = att.k7["a"]
    assert.ok(k !== undefined, "no 7d ratio learned")
    // 0.003 of the window per hour on 0.6 USD an hour
    assert.ok(Math.abs(k / 0.005 - 1) < 0.3, `k7=${k}`)
  })

  it("a session's attributed 7d rate is above zero", () => {
    const inp = weeklyWorld()
    const r = burnReport(inp, { session: "root" })
    assert.ok(r.rates!.share7 > 0, `share7=${r.rates!.share7}`)
  })

  it("drops a span a gauge reset cuts", () => {
    const inp = weeklyWorld()
    const reset = inp.pace.map((s) =>
      s.account === "a" && s.at === NOW - 100 * 60 * MIN
        ? { ...s, u7: 0.02 }
        : s,
    )
    const k = learnAttribution(inp.reqs, reset).k7["a"]
    assert.ok(k !== undefined && Math.abs(k / 0.005 - 1) < 0.35, `k7=${k}`)
  })
})

describe("weekly projection in the burn report", () => {
  it("lists each account's 7d use, reset and attributed rate", () => {
    const r = burnReport(weeklyWorld(), { session: "root" })
    const a = r.weekly!.accounts.find((x) => x.account === "a")!
    const b = r.weekly!.accounts.find((x) => x.account === "b")!
    assert.equal(a.used, 0.93)
    assert.equal(a.resetsAt, NOW_S + 2 * 86400)
    assert.equal(b.used, 1)
    assert.ok(a.ratePerHour > 0)
    assert.ok(a.runsOutAt !== undefined && a.runsOutAt < NOW_S + 2 * 86400)
  })

  it("puts the pool's weekly exhaustion before the reset", () => {
    const wk = burnReport(weeklyWorld(), { session: "root" }).weekly!
    assert.ok(wk.known)
    assert.ok(wk.p50 > NOW_S && wk.p50 < wk.horizon, `p50=${wk.p50 - NOW_S}s`)
    assert.ok(wk.p10 <= wk.p50 && wk.p50 <= wk.p90)
    assert.ok(wk.pOk < 0.5)
  })

  it("prints the weekly lines and drops the not-simulated note", () => {
    const text = formatBurn(
      burnReport(weeklyWorld(), { session: "root" }),
      () => "12:00",
      (s) => `acct-${s}`,
    )
    assert.doesNotMatch(text, /weekly window not simulated/)
    assert.match(text, /acct-a\s+7d 93%/)
    assert.match(text, /acct-b\s+7d 100%/)
    assert.match(text, /weekly exhaustion: P10/)
  })

  it("says so when no account has a 7d reading", () => {
    const inp = { ...weeklyWorld(), quota: {} as never }
    const r = burnReport(inp, { session: "root" })
    assert.equal(r.weekly!.known, false)
    assert.match(
      formatBurn(r, () => "12:00"),
      /weekly window not simulated \(no 7d reading/,
    )
  })
})
