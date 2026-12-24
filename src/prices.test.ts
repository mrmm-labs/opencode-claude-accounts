import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { cacheReadRatio, priceOf } from "./prices.ts"

const io = (model: string, context?: number) => {
  const p = priceOf(model, context)
  return p && [p.input, p.output, p.cacheRead, p.write5m]
}

describe("priceOf", () => {
  it("prices each model version at its own list price", () => {
    assert.deepEqual(io("claude-opus-4-1-20250805"), [15, 75, 1.5, 18.75])
    assert.deepEqual(io("claude-opus-4-20250514"), [15, 75, 1.5, 18.75])
    assert.deepEqual(io("claude-opus-4-8"), [5, 25, 0.5, 6.25])
    assert.deepEqual(io("claude-opus-5"), [5, 25, 0.5, 6.25])
    assert.deepEqual(io("claude-opus-5-5"), [4, 20, 0.2, 5])
    assert.deepEqual(io("claude-opus-5-6"), [4, 20, 0.2, 5])
    assert.deepEqual(io("claude-sonnet-4-6"), [3, 15, 0.3, 3.75])
    assert.deepEqual(io("claude-3-7-sonnet-20250219"), [3, 15, 0.3, 3.75])
    assert.deepEqual(io("claude-sonnet-5"), [2, 10, 0.2, 2.5])
    assert.deepEqual(io("claude-sonnet-5-6"), [2, 10, 0.1, 2.5])
    assert.deepEqual(io("claude-haiku-4-5-20251001"), [1, 5, 0.1, 1.25])
    assert.deepEqual(io("claude-3-5-haiku-20241022"), [0.8, 4, 0.08, 1])
    assert.deepEqual(io("claude-fable-5"), [10, 50, 1, 12.5])
    assert.deepEqual(io("claude-fable-5-2"), [8, 40, 0.2, 10])
  })

  it("charges Haiku 5.5 more above 100k of context", () => {
    assert.deepEqual(io("claude-haiku-5-5", 100_000), [0.1, 0.5, 0.01, 0.125])
    assert.deepEqual(io("claude-haiku-5-5", 100_001), [0.5, 2.5, 0.05, 0.625])
  })

  it("falls back to the newest price of the family", () => {
    assert.deepEqual(io("claude-opus-6"), io("claude-opus-5-6"))
    assert.deepEqual(io("claude-sonnet-5-9"), io("claude-sonnet-5-6"))
    assert.deepEqual(io("sonnet"), io("claude-sonnet-5-6"))
    assert.equal(priceOf("gpt-x"), undefined)
  })

  it("gives the cache-read share of the input price", () => {
    assert.equal(cacheReadRatio("claude-opus-5-6"), 0.05)
    assert.equal(cacheReadRatio("claude-opus-4-8"), 0.1)
    assert.equal(cacheReadRatio("gpt-x"), 0.1)
  })
})
