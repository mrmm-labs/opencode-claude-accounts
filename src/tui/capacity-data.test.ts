import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { appendWork, paceSamples, readWork } from "./capacity-data.ts"

const NOW = 1_800_000_000_000
const rec = (session: string, at = NOW) => ({
  at,
  session,
  model: "sonnet",
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  u5: 0.1,
  u7: 0.01,
  hours: 1,
})

describe("work log", () => {
  it("round-trips lines, skips a torn one and drops stale rows", () => {
    const path = join(mkdtempSync(join(tmpdir(), "cauth-work-")), "work.jsonl")
    appendWork(rec("a"), path)
    appendWork(rec("old", NOW - 200 * 86_400_000), path)
    appendWork(rec("b"), path)
    appendFileSync(path, '{"at": 1, "sess')
    assert.deepEqual(
      readWork(path, NOW).map((w) => w.session),
      ["a", "b"],
    )
  })

  it("reads nothing from a missing file", () => {
    assert.deepEqual(readWork("/nonexistent/work.jsonl", NOW), [])
  })
})

describe("paceSamples", () => {
  const sample = (at: number) => ({ account: "a", at, u5: 0.1 })
  it("prefers the compact samples once they span an hour", () => {
    const long = [sample(NOW), sample(NOW - 2 * 3_600_000)]
    assert.equal(
      paceSamples(long, NOW, () => []),
      long,
    )
  })
  it("falls back to the request log on a fresh install", () => {
    const events = () =>
      [
        { kind: "request", account: "a", created_at: NOW, utilization_5h: 0.2 },
      ] as never
    assert.deepEqual(paceSamples([], NOW, events), [
      { account: "a", at: NOW, u5: 0.2, u7: undefined },
    ])
  })
})
