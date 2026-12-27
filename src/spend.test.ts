import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { costUsd } from "./otel.ts"
import { modelMetrics } from "./otel-metrics.ts"
import { PRICES_VERSION } from "./prices.ts"
import { recordSpend } from "./spend.ts"

const AT = Date.UTC(2026, 11, 27, 12)
const model = "claude-opus-5-6"
const usage = {
  input: 1_000_000,
  output: 0,
  cacheRead: 0,
  cacheWrite: 1_000_000,
  cacheWrite1h: 1_000_000,
}

describe("recordSpend", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "spend-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("prices a 1-hour cache write at 2x input, and the metrics carry the same numbers", () => {
    // 4 for the input, 5 for the 5-minute write, 8 for the 1-hour write.
    const cost = costUsd(model, usage)
    assert.equal(cost, 17)
    recordSpend({ session: "ses_1", model, usage, cost }, AT, dir)
    const row = JSON.parse(
      readFileSync(join(dir, "2026-12-27.jsonl"), "utf8"),
    ) as Record<string, unknown>
    assert.deepEqual(row, {
      time: "2026-12-27T12:00:00.000Z",
      session: "ses_1",
      model,
      input: 1_000_000,
      output: 0,
      cache_read: 0,
      cache_write_5m: 1_000_000,
      cache_write_1h: 1_000_000,
      cost_usd: 17,
      prices: PRICES_VERSION,
    })
    const points = modelMetrics({
      model,
      status: 200,
      usage,
      cost,
      seconds: 1,
      at: AT,
    })
    const tokens = (type: string) =>
      points.find((p) => p.attrs["gen_ai.token.type"] === type)?.value
    assert.equal(tokens("cache_creation_5m"), row.cache_write_5m)
    assert.equal(tokens("cache_creation_1h"), row.cache_write_1h)
    assert.equal(
      points.find((p) => p.name === "agent.cost.usd")?.value,
      row.cost_usd,
    )
  })

  it("lets only the owner read the folder and the file", () => {
    const spend = join(dir, "spend")
    recordSpend({ model, usage, cost: 1 }, AT, spend)
    assert.equal(statSync(spend).mode & 0o777, 0o700)
    assert.equal(statSync(join(spend, "2026-12-27.jsonl")).mode & 0o777, 0o600)
  })

  it("loses and mixes no line when several processes write at once", async () => {
    const script = `
      import { recordSpend } from ${JSON.stringify(new URL("./spend.ts", import.meta.url).href)}
      for (let i = 0; i < 300; i++)
        recordSpend(
          { session: process.pid + "-" + i, model: "m", usage: ${JSON.stringify(usage)}, cost: 1 },
          ${AT},
          ${JSON.stringify(dir)},
        )
    `
    const codes = await Promise.all(
      [1, 2, 3, 4].map(async () => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--input-type=module", "-e", script],
          { stdio: "ignore" },
        )
        const [code] = (await once(child, "exit")) as [number | null]
        return code
      }),
    )
    assert.deepEqual(codes, [0, 0, 0, 0])
    const sessions = readFileSync(join(dir, "2026-12-27.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { session: string }).session)
    assert.equal(new Set(sessions).size, 1200)
    assert.equal(sessions.length, 1200)
  })

  it("keeps seven days and touches no other file", () => {
    for (const name of ["2026-12-20.jsonl", "2026-12-21.jsonl", "notes.txt"])
      writeFileSync(join(dir, name), "")
    recordSpend({ model, usage, cost: 1 }, AT, dir)
    assert.deepEqual(readdirSync(dir).sort(), [
      "2026-12-21.jsonl",
      "2026-12-27.jsonl",
      "notes.txt",
    ])
  })

  it("stops at the size limit of a day and never throws", () => {
    const file = join(dir, "2026-12-27.jsonl")
    writeFileSync(file, "")
    truncateSync(file, 33 * 1024 * 1024)
    recordSpend({ model, usage, cost: 1 }, AT, dir)
    assert.equal(readFileSync(file).length, 33 * 1024 * 1024)
    recordSpend({ model, usage, cost: 1 }, AT, join(file, "not-a-folder"))
  })
})
