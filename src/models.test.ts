import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { editTarget, modelLiteral, setJsoncValue } from "./config-edit.ts"
import {
  unaskedSteps,
  isStepUp,
  modelRows,
  pinsFor,
  readSteps,
  recordStep,
} from "./models.ts"
import { includedSpent } from "./balance/quota.ts"

const TABLE = `{
  // keep me
  "agentModels": {
    // and me
    "general": "claude-sonnet-5-5",
    "reviewer": "claude-opus-5-5"
  },
  "strategy": "sticky"
}`

describe("modelLiteral", () => {
  it("edits a config file that does not exist yet", () => {
    const dir = mkdtempSync(join(tmpdir(), "models-config-"))
    const paths = [join(dir, "a.jsonc"), join(dir, "a.json")]
    const change = () => {
      const { text } = editTarget(paths)
      const next = modelLiteral(
        text,
        "agentModels",
        "general",
        "claude-haiku-5-5",
        ["general"],
      )
      assert.ok("literal" in next)
      return setJsoncValue(text, "agentModels", next.literal)
    }
    assert.match(change()!, /"general":"claude-haiku-5-5"/)
    assert.equal(editTarget(paths).path, paths[0])
    writeFileSync(paths[1]!, "{}")
    assert.equal(editTarget(paths).path, paths[1])
    rmSync(dir, { recursive: true })
  })
  const change = (text: string, name: string, model: string) =>
    modelLiteral(text, "agentModels", name, model, ["general", "builder"])

  it("changes one row and keeps the comments", () => {
    assert.deepEqual(change(TABLE, "general", "claude-haiku-5-5"), {
      literal: `{
    // and me
    "general": "claude-haiku-5-5",
    "reviewer": "claude-opus-5-5"
  }`,
    })
  })

  it("starts the key when it is missing or empty", () => {
    for (const text of [`{ "strategy": "sticky" }`, `{ "agentModels": {} }`])
      assert.deepEqual(change(text, "builder", "claude-haiku-5-5"), {
        literal: `{"builder":"claude-haiku-5-5"}`,
      })
  })

  it("refuses unknown names", () => {
    for (const [name, model] of [
      ["general", "claude-sonet-5-5"],
      ["genral", "claude-haiku-5-5"],
    ])
      assert.ok("reason" in change(TABLE, name!, model!))
    assert.ok(
      "reason" in
        modelLiteral(TABLE, "quickTaskModels", "x", "claude-haiku-5-5", []),
    )
  })
})

describe("models", () => {
  it("counts only a dearer model as a step up", () => {
    assert.equal(isStepUp("claude-sonnet-5-5", "claude-opus-5-5"), true)
    assert.equal(isStepUp("claude-opus-5-5", "claude-sonnet-5-5"), false)
    assert.equal(isStepUp(undefined, "claude-haiku-5-5"), false)
    assert.equal(isStepUp(undefined, "claude-sonnet-5-5"), true)
  })

  it("sees a spent allowance only while its window is open", () => {
    const q = (utilization: number, resetsAt: number) => ({
      observedAt: 0,
      fiveHour: { utilization, resetsAt },
    })
    assert.equal(includedSpent(q(1, 200), 100), true)
    assert.equal(includedSpent(q(1, 50), 100), false)
    assert.equal(includedSpent(q(0.9, 200), 100), false)
    assert.equal(includedSpent(undefined, 100), false)
  })

  it("applies a session's steps to its own children only", () => {
    const path = join(mkdtempSync(join(tmpdir(), "steps-")), "s.jsonl")
    recordStep(
      {
        at: "2026-01-01T00:00:00Z",
        session: "p",
        agent: "general",
        model: "claude-opus-5-5",
        up: true,
        how: "user approved",
        reason: "hard",
      },
      path,
    )
    const table = { general: "claude-haiku-5-5" }
    assert.equal(pinsFor(table, "p", path).general, "claude-opus-5-5")
    assert.equal(pinsFor(table, "other", path).general, "claude-haiku-5-5")
    assert.equal(pinsFor(table, undefined, path).general, "claude-haiku-5-5")
    const rows = modelRows(
      { agentModels: table, quickTaskModels: {} },
      ["general"],
      readSteps(path),
    )
    assert.equal(rows.at(-1)?.category, "Steps up")
  })

  it("counts any change from a model with no known price as a step up", () => {
    assert.equal(isStepUp("claude-unlisted-9", "claude-haiku-5-5"), true)
    const rows = modelRows(
      {
        agentModels: { general: "claude-unlisted-9" },
        quickTaskModels: {},
      },
      [],
      [],
    )
    assert.match(rows[0]!.description, /no known price/)
  })

  it("picks out the new steps up nobody was asked about", () => {
    const step = { session: "s", agent: "a", model: "m", reason: "r", up: true }
    const steps = [
      { ...step, at: "2026-01-01", how: "two failed checks" as const },
      { ...step, at: "2026-01-03", how: "two failed checks" as const },
      { ...step, at: "2026-01-04", how: "user approved" as const },
    ]
    assert.deepEqual(
      unaskedSteps(steps, "2026-01-02").map((s) => s.at),
      ["2026-01-03"],
    )
  })
})
