import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { learnAttribution } from "./burn.ts"
import {
  activeSubagents,
  agentDemand,
  capacity,
  capacityRow,
  dedupeWork,
  adviceLine,
  DEFAULT_PACE,
  formatCapacity,
  posterior,
  warningText,
  workReport,
  zOf,
  type AgentSample,
} from "./capacity.ts"
import { weeklyWorld, world } from "./burn.test.ts"

const s = (pace: number, over: Partial<AgentSample> = {}): AgentSample => ({
  family: "sonnet",
  pace,
  total: pace,
  ...over,
})

describe("zOf", () => {
  it("is the normal quantile, 0 at the median", () => {
    assert.equal(zOf(0.5), 0)
    assert.ok(Math.abs(zOf(0.9) - 1.2816) < 1e-3)
    assert.ok(Math.abs(zOf(0.8) - 0.8416) < 1e-3)
  })
})

describe("shrinkage", () => {
  it("with no samples the prior stands", () => {
    const p = posterior([], "sonnet")
    assert.equal(p.n, 0)
    assert.ok(Math.abs(p.pace - DEFAULT_PACE) < 1e-9)
    assert.ok(posterior([], "opus").pace > posterior([], "haiku").pace)
  })

  it("one sample moves the mean a quarter of the way", () => {
    const p = posterior([s(0.4)], "sonnet")
    assert.ok(Math.abs(p.pace - (0.4 + 3 * DEFAULT_PACE) / 4) < 1e-9)
  })

  it("many samples leave the data", () => {
    const p = posterior(
      Array.from({ length: 300 }, () => s(0.4)),
      "sonnet",
    )
    assert.ok(Math.abs(p.pace - 0.4) < 0.01)
  })

  it("shrinks (model, agent, complexity) toward its parents", () => {
    const xs = [
      s(0.5, { agent: "x", complexity: "large" }),
      s(0.1, { agent: "y" }),
    ]
    const all = posterior(xs, "sonnet")
    const agent = posterior(xs, "sonnet", "x")
    const cls = posterior(xs, "sonnet", "x", "large")
    assert.equal(cls.n, 1)
    assert.ok(agent.pace > all.pace)
    assert.ok(cls.pace > 0.1 && cls.pace < 0.5)
  })

  it("more evidence shrinks the confidence inflation", () => {
    const att = learnAttribution(world().reqs)
    const few = agentDemand([s(0.2)], att, "sonnet", undefined, 1.28, 3)
    const many = agentDemand(
      Array.from({ length: 100 }, () => s(0.2)),
      att,
      "sonnet",
      undefined,
      1.28,
      3,
    )
    assert.ok(few.effective / few.pace > many.effective / many.pace)
  })

  it("an estimate caps the pace by its total over the horizon", () => {
    const inp = world()
    const att = learnAttribution(inp.reqs)
    const free = agentDemand([], att, "sonnet", { complexity: "trivial" }, 0, 3)
    assert.ok(free.effective < free.pace)
  })
})

describe("capacity", () => {
  it("is deterministic", () => {
    assert.deepEqual(capacity(world(), {}), capacity(world(), {}))
  })

  it("never advises more agents when outside load rises", () => {
    const counts = [0.005, 0.02, 0.05, 0.1, 0.3].map((rate) =>
      capacity(world({ rate }), { confidence: 0.9 }).models.reduce(
        (n, m) => n + m.safe.at,
        0,
      ),
    )
    for (let i = 1; i < counts.length; i++)
      assert.ok(counts[i]! <= counts[i - 1]!, `${counts}`)
    assert.ok(counts[0]! > counts[counts.length - 1]!, `${counts}`)
  })

  it("a lower confidence never advises fewer", () => {
    for (const m of capacity(world({ rate: 0.3 })).models)
      assert.ok(m.safe.p50 >= m.safe.p80 && m.safe.p80 >= m.safe.p90)
  })

  it("a dearer model never fits more agents", () => {
    const m = Object.fromEntries(
      capacity(world({ rate: 0.03 })).models.map((x) => [x.family, x.safe.p90]),
    )
    assert.ok(m.haiku! >= m.sonnet! && m.sonnet! >= m.opus!)
  })

  it("limits to the model asked for and reports fit for a work spec", () => {
    const c = capacity(world(), {
      model: "claude-opus-5",
      work: { complexity: "small" },
    })
    assert.deepEqual(
      c.models.map((x) => x.family),
      ["opus"],
    )
    assert.equal(typeof c.models[0]!.fits, "boolean")
  })

  it("flags an untrained ratio and has a sidebar row", () => {
    const empty = { ...world(), reqs: [] }
    assert.equal(capacity(empty).untrained, true)
    assert.match(
      capacityRow(capacity(world()))!.value,
      /^safe \+\d+ sonnet · \+\d+ opus \(P90\)$/,
    )
  })
})

describe("weekly window", () => {
  const near = () => capacity(weeklyWorld(), { confidence: 0.9 })

  it("advises nothing and says 7d binds when the accounts are at the weekly limit", () => {
    const c = near()
    for (const m of c.models) {
      assert.equal(m.safe.at, 0, m.family)
      assert.equal(m.by.week, 0, m.family)
      // Opus burns twice Sonnet's share, so its 5h window can be full as well.
      assert.notEqual(m.binds, "5h", m.family)
    }
  })

  it("does not say 7d binds when the week has room", () => {
    const c = capacity(weeklyWorld({ u7a: 0.1, u7b: 0.1 }), { confidence: 0.9 })
    assert.ok(c.models.some((m) => m.safe.at > 0))
    for (const m of c.models) assert.notEqual(m.binds, "7d", m.family)
  })

  it("never advises more agents when weekly use rises", () => {
    const counts = [0.1, 0.5, 0.8, 0.93].map((u) =>
      capacity(weeklyWorld({ u7a: u, u7b: u }), {
        confidence: 0.9,
      }).models.reduce((n, m) => n + m.safe.at, 0),
    )
    for (let i = 1; i < counts.length; i++)
      assert.ok(counts[i]! <= counts[i - 1]!, `${counts}`)
  })

  it("prints which window binds and no longer the not-simulated note", () => {
    const text = formatCapacity(near(), () => "12:00")
    assert.match(text, /7d binds/)
    assert.doesNotMatch(text, /weekly window not simulated/)
    assert.match(
      adviceLine(near(), () => "12:00"),
      /7d/,
    )
  })

  it("marks the sidebar row when 7d binds", () => {
    assert.match(capacityRow(near())!.value, /7d/)
  })
})

describe("spawn warning", () => {
  const c = capacity(world({ rate: 0.03 }))
  const sonnet = c.models.find((m) => m.family === "sonnet")!.safe.at

  it("warns when the count is past the advice, with the advice in it", () => {
    const w = warningText(c, "sonnet", sonnet + 1, String)
    assert.ok(w)
    assert.match(w.message, new RegExp(`advised safe is ${sonnet}`))
  })

  it("is silent within the advice and for an unknown family", () => {
    assert.equal(warningText(c, "sonnet", sonnet, String), undefined)
    assert.equal(warningText(c, "other", 99, String), undefined)
  })

  it("counts only subagents that started recently, plus the new one", () => {
    const now = 1_800_000_000_000
    const r = (session: string, at: number, parent?: string) => ({
      at,
      account: "a",
      model: "claude-sonnet-4",
      session,
      ...(parent ? { parent } : {}),
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.1,
    })
    const reqs = [
      r("old", now - 60 * 60_000, "p"),
      r("a", now - 60_000, "p"),
      r("a", now - 30_000, "p"),
      r("root", now - 1000),
    ]
    assert.equal(activeSubagents(reqs, "sonnet", now, "new"), 2)
    assert.equal(
      activeSubagents(reqs, "sonnet", now, "new", 5 * 60_000, ["x"]),
      3,
    )
  })
})

describe("work report", () => {
  it("counts a session reported twice once, with the later figures", () => {
    const rec = (at: number, u5: number) => ({
      at,
      session: "x",
      model: "sonnet",
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      u5,
      u7: 0,
      hours: 1,
    })
    const d = dedupeWork([rec(2, 0.5), rec(1, 0.1)])
    assert.equal(d.length, 1)
    assert.equal(d[0]!.u5, 0.5)
  })

  it("reports tokens, utilisation and the pool's pace before and after", () => {
    const r = workReport(world({ sessions: true }), "root", true, {
      complexity: "small",
    })!
    assert.equal(r.sessions, 2)
    assert.equal(r.record.complexity, "small")
    assert.ok(r.record.u5 > 0 && r.record.input > 0)
    assert.equal(workReport(world(), "nobody", true), undefined)
  })
})
