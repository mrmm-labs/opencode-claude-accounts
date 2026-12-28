import assert from "node:assert/strict"
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { MAX_BYTES, runQuickTask, type QuickContext } from "./quick-task.ts"

const LOG = `${"ok line\n".repeat(40)}FAIL: disk full\n`

function upstream(answer: string) {
  const sent: string[] = []
  return {
    sent,
    send: async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: answer }] }),
      )
    },
  }
}

const dir = mkdtempSync(join(tmpdir(), "quick-"))
writeFileSync(join(dir, "run.log"), LOG)
writeFileSync(join(dir, "big.log"), "x".repeat(MAX_BYTES + 1))
const ctx: QuickContext = { sessionID: "s", directory: dir }
const run = (
  answer: string,
  args: Partial<Parameters<typeof runQuickTask>[1]>,
  context = ctx,
) => {
  const up = upstream(answer)
  return {
    up,
    result: runQuickTask(
      up.send,
      { kind: "log_summary", ...args },
      context,
      "claude-haiku-5-5",
    ),
  }
}

describe("quick_task", () => {
  it("sends the file as data, with no tools", async () => {
    const { up, result } = run("disk is full", { path: "run.log" })
    assert.equal(await result, "disk is full")
    const body = JSON.parse(up.sent[0]!)
    assert.equal(body.tools, undefined)
    assert.match(body.messages[0].content, /<data-\w+>\n[\s\S]*FAIL: disk full/)
  })

  it("never returns the whole input", async () => {
    await assert.rejects(
      run(`here: ${LOG}`, { path: "run.log" }).result,
      /repeated the whole input/,
    )
  })

  it("refuses input over the limit and sends nothing", async () => {
    for (const args of [
      { path: "big.log" },
      { text: "x".repeat(MAX_BYTES + 1) },
    ]) {
      const { up, result } = run("no", args)
      await assert.rejects(result, /400001 bytes, over the limit of 400000/)
      assert.equal(up.sent.length, 0)
    }
  })

  it("warns about a quoted line that is not in the log", async () => {
    const out = await run("```\nFAIL: disk on fire\n```", { path: "run.log" })
      .result
    assert.match(out, /not in the log as written/)
  })

  it("needs a reason for a commit message", async () => {
    await assert.rejects(
      run("x", { kind: "commit_message", text: "diff" }).result,
      /needs a reason/,
    )
  })

  it("asks to read the file a link points to", async () => {
    const asked: string[] = []
    symlinkSync(join(homedir(), ".zshrc-quick-none"), join(dir, "dangling"))
    writeFileSync(join(dir, "secret.env"), "k=v")
    symlinkSync(join(dir, "secret.env"), join(dir, "notes"))
    const context: QuickContext = {
      ...ctx,
      ask: async (input) => {
        asked.push(...input.patterns)
        throw new Error("denied")
      },
    }
    const { up, result } = run("x", { path: "notes" }, context)
    await assert.rejects(result, /denied/)
    assert.deepEqual(asked, ["secret.env", "notes"])
    assert.equal(up.sent.length, 0)
  })

  it("without a permission check, keeps to the session and temp folders", async () => {
    symlinkSync("/etc/hosts", join(dir, "hosts"))
    for (const path of ["/etc/hosts", "hosts"])
      await assert.rejects(run("x", { path }).result, /only files in/)
  })
})
