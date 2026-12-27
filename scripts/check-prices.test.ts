import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { comparePrices } from "./check-prices.ts"

const PAGE = `## Model pricing

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Mythos 5.2 ([limited availability](https://example.com/a)) | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |

Text after the table.
`
const check = (page: string) =>
  comparePrices(page, ["claude-opus-5-6", "claude-haiku-5-5"])

describe("comparePrices", () => {
  it("accepts a page that agrees with the table", () => {
    assert.deepEqual(check(PAGE), [])
  })

  it("reports a changed price, also of the 1-hour write alone", () => {
    const [problem, ...rest] = check(
      PAGE.replace("$8 / MTok | $0.20", "$9 / MTok | $0.20"),
    )
    assert.match(problem ?? "", /Claude Opus 5\.6: page 4, 5, 9/)
    assert.deepEqual(rest, [])
  })

  it("reports a model in use that is gone, and a family it does not know", () => {
    const page = PAGE.replace("Claude Opus 5.6", "Claude Sonata 1")
    assert.deepEqual(check(page), [
      "claude-sonata-1 is on the page and not in the table",
      "claude-opus-5-6 is in use and not on the page",
    ])
  })

  it("reports a page it cannot read", () => {
    assert.match(check("<html>moved</html>")[0] ?? "", /not on the page/)
    assert.match(
      check(PAGE.replace("$20 / MTok |", "on request |"))[0] ?? "",
      /cannot read this row/,
    )
  })
})
