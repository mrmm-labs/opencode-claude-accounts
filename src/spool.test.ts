import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { Exporter } from "./otel.ts"
import { Spool, spoolHealth } from "./spool.ts"

const file = () =>
  join(mkdtempSync(join(tmpdir(), "spool-")), "otel-spool.jsonl")
const span = (name: string) => ({
  name,
  session: "s",
  start: 1,
  end: 2,
  attrs: {},
})
const names = (init: RequestInit) =>
  (
    JSON.parse(init.body as string).resourceSpans[0].scopeSpans[0]
      .spans as any[]
  ).map((s) => s.name)

describe("Spool", () => {
  it("keeps what is appended, in order, and empties on clear", () => {
    const s = new Spool(file(), 1000)
    s.append("a")
    s.append("b")
    assert.deepEqual(s.read(), ["a", "b"])
    s.clear()
    assert.deepEqual(s.read(), [])
  })

  it("drops the oldest lines first when full and counts them", () => {
    const s = new Spool(file(), 10)
    for (const l of ["aaaa", "bbbb", "cccc"]) s.append(l)
    assert.deepEqual(s.read(), ["bbbb", "cccc"])
    assert.equal(s.dropped, 1)
    assert.ok(s.size() <= 10)
  })

  it("never grows past the cap, and a line bigger than the cap is dropped", () => {
    const p = file()
    const s = new Spool(p, 20)
    for (let i = 0; i < 50; i++) s.append("x".repeat(7))
    assert.ok(statSync(p).size <= 20)
    s.append("y".repeat(40))
    assert.ok(!readFileSync(p, "utf8").includes("y"))
  })
})

describe("Exporter with a spool", () => {
  const cfg = () => ({ endpoint: "http://c" })

  it("spools while the collector is down and replays in order when it is back", async () => {
    const sp = new Spool(file(), 1_000_000)
    let up = false
    const got: string[][] = []
    const post = async (_u: string, init: RequestInit) => {
      if (!up) throw new Error("ECONNREFUSED")
      got.push(names(init))
      return { ok: true, status: 200 }
    }
    const ex = new Exporter(cfg, post, 1, sp)
    ex.add(span("one"))
    await ex.flush()
    ex.add(span("two"))
    await ex.flush()
    assert.equal(sp.read().length, 2)
    up = true
    ex.add(span("three"))
    await ex.flush()
    assert.deepEqual(got, [["one"], ["two"], ["three"]])
    assert.deepEqual(sp.read(), [])
  })

  it("spools a 5xx and keeps the rest of the spool when a replay fails", async () => {
    const sp = new Spool(file(), 1_000_000)
    let status = 503
    const post = async () => ({ ok: status < 400, status })
    const ex = new Exporter(cfg, post, 1, sp)
    ex.add(span("one"))
    await ex.flush()
    ex.add(span("two"))
    await ex.flush()
    assert.equal(sp.read().length, 2)
    status = 200
  })

  it("does not spool a 4xx, which a replay would never fix", async () => {
    const sp = new Spool(file(), 1_000_000)
    const ex = new Exporter(
      cfg,
      async () => ({ ok: false, status: 404 }),
      1,
      sp,
    )
    ex.add(span("one"))
    await ex.flush()
    assert.deepEqual(sp.read(), [])
  })

  it("makes no spool file when the endpoint is not set", async () => {
    const p = file()
    const ex = new Exporter(
      () => undefined,
      async () => ({ ok: true }),
      1,
      new Spool(p, 100),
    )
    ex.add(span("one"))
    await ex.flush()
    assert.throws(() => statSync(p))
  })
})

describe("spoolHealth", () => {
  const H = 3_600_000
  const setup = (cap = 1000) => {
    const p = file()
    return {
      s: new Spool(p, cap),
      sample: p.replace(/\.jsonl$/, "-sample.json"),
    }
  }

  it("takes a baseline on the first call and reports growth against it", () => {
    const { s, sample } = setup()
    const first = spoolHealth(s, sample, 0)
    assert.deepEqual(first, {
      size: 0,
      cap: 1000,
      dropped: 0,
      growth: 0,
      sinceMs: 0,
      nearCap: false,
      fastGrowth: false,
    })
    s.append("x".repeat(99))
    const later = spoolHealth(s, sample, 3 * H)
    assert.equal(later.size, 100)
    assert.equal(later.growth, 100)
    assert.equal(later.sinceMs, 3 * H)
  })

  it("flags a spool over 80% of its cap", () => {
    const { s, sample } = setup(100)
    s.append("x".repeat(80))
    assert.equal(spoolHealth(s, sample, 0).nearCap, true)
  })

  it("flags growth over the daily budget, scaled to a day", () => {
    const { s, sample } = setup()
    spoolHealth(s, sample, 0, 50)
    s.append("x".repeat(59))
    assert.equal(spoolHealth(s, sample, H, 50).fastGrowth, true)
    assert.equal(spoolHealth(s, sample, H, 100).fastGrowth, false)
  })

  it("rolls the baseline once it is a day old", () => {
    const { s, sample } = setup()
    spoolHealth(s, sample, 0)
    s.append("x".repeat(9))
    assert.equal(spoolHealth(s, sample, 25 * H).growth, 10)
    assert.equal(spoolHealth(s, sample, 26 * H).growth, 0)
  })
})
