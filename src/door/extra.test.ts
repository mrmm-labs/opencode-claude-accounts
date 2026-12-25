import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { bookExtra, nextDayS, settleExtra, worstUsd } from "./extra.ts"

const DAY = Date.UTC(2026, 0, 2, 12)
const file = () => join(mkdtempSync(join(tmpdir(), "door-extra-")), "l.json")

describe("paid extra ledger", () => {
  it("books up to the daily maximum and not past it", () => {
    const f = file()
    assert.ok(bookExtra("a", 3, 5, DAY, f))
    assert.equal(bookExtra("a", 2.01, 5, DAY, f), undefined)
    assert.ok(bookExtra("a", 2, 5, DAY, f))
    assert.ok(bookExtra("b", 5, 5, DAY, f), "accounts are counted apart")
    assert.ok(bookExtra("a", 5, 5, DAY + 86_400_000, f), "a new day is new")
  })

  it("gives back what the call did not cost", () => {
    const f = file()
    const b = bookExtra("a", 5, 5, DAY, f)
    assert.ok(b)
    settleExtra(b, 1, f)
    assert.equal(JSON.parse(readFileSync(f, "utf8"))["2026-01-02"].a, 1)
    assert.ok(bookExtra("a", 4, 5, DAY, f))
  })

  it("books nothing when the ledger is damaged", () => {
    const f = file()
    writeFileSync(f, "{ not json")
    assert.equal(bookExtra("a", 1, 5, DAY, f), undefined)
  })

  it("starts the next day at midnight UTC", () => {
    assert.equal(nextDayS(DAY), Date.UTC(2026, 0, 3) / 1000)
  })
})

describe("worst case", () => {
  const body = { model: "claude-opus-4-5", max_tokens: 1000, messages: [] }

  it("grows with the input and the answer it allows", () => {
    const base = worstUsd(body, 1000)
    assert.ok(base && base > 0)
    assert.ok(worstUsd(body, 2000)! > base)
    assert.ok(worstUsd({ ...body, max_tokens: 2000 }, 1000)! > base)
  })

  it("does not trust the size of a body with media", () => {
    const image = {
      ...body,
      messages: [{ role: "user", content: [{ type: "image" }] }],
    }
    assert.ok(worstUsd(image, 1000)! > worstUsd(body, 1000)! * 10)
  })

  it("is unknown for what is priced apart or not at all", () => {
    assert.equal(worstUsd({ ...body, model: "someone-else" }, 10), undefined)
    assert.equal(worstUsd({ model: body.model }, 10), undefined)
    assert.equal(
      worstUsd({ ...body, tools: [{ type: "web_search_20250305" }] }, 10),
      undefined,
    )
    assert.equal(worstUsd({ ...body, service_tier: "auto" }, 10), undefined)
  })
})
