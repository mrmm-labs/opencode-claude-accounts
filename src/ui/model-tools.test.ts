import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"

import { readSteps } from "../models.ts"
import { modelTools } from "./model-tools.ts"

describe("claude_child_model", () => {
  const home = process.env.HOME
  before(() => {
    process.env.HOME = mkdtempSync(join(tmpdir(), "model-tools-"))
  })
  after(() => {
    process.env.HOME = home
  })

  const call = async (
    args: { agent: string; model: string; failed_runs?: string[] },
    context: object = {},
  ) => {
    const tools = await modelTools({
      fetch: () => undefined,
      agents: async () => ["general"],
    })
    return tools.claude_child_model.execute({ reason: "r", ...args }, {
      sessionID: "p",
      directory: "/",
      ...context,
    } as never)
  }
  const dear = { agent: "general", model: "claude-opus-5-5" }

  it("does not go up without approval", async () => {
    await assert.rejects(call(dear), /refused/)
    await assert.rejects(
      call(dear, {
        askUser: async () => {
          throw new Error("no")
        },
      }),
      /no/,
    )
    await assert.rejects(
      call({ ...dear, failed_runs: ["run-1", "run-1"] }),
      /refused/,
    )
    assert.deepEqual(readSteps(), [])
  })

  it("refuses unknown names", async () => {
    await assert.rejects(call({ ...dear, model: "opus" }), /unknown model/)
    await assert.rejects(call({ ...dear, agent: "nobody" }), /unknown agent/)
  })

  it("goes down alone, and up on approval or two failed checks", async () => {
    await call({ agent: "general", model: "claude-haiku-5-5" })
    let asked = ""
    await call(dear, {
      askUser: async (input: { permission: string }) => {
        asked = input.permission
      },
    })
    // OpenCode 2 shows only this name in its prompt.
    assert.match(asked, /^claude_model_step_up: \S+ -> claude-/)
    await call({ agent: "general", model: "claude-haiku-5-5" })
    await call({ ...dear, failed_runs: ["run-1", "run-2"] })
    assert.deepEqual(
      readSteps().map((s) => s.how),
      ["alone", "user approved", "alone", "two failed checks"],
    )
  })
})
