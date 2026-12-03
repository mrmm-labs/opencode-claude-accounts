import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { resetStarts, spawnWarning } from "./capacity-warn.ts"

describe("spawnWarning", () => {
  it("is silent with no pool to advise from, and never throws", () => {
    resetStarts()
    assert.doesNotThrow(() =>
      spawnWarning("ses_x", "claude-sonnet-4", Date.now()),
    )
  })
})
