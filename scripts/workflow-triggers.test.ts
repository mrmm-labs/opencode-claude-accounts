/**
 * GitHub blocks `pull_request_target` on public repositories by default: the run
 * ends in a startup failure and adds no check to the pull request, so a PR looks
 * green although the workflow never ran.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { describe, it } from "node:test"

const DIR = new URL("../.github/workflows/", import.meta.url)

describe("workflow triggers", () => {
  it("uses no trigger that GitHub refuses to start", () => {
    const blocked = readdirSync(DIR).filter((name) =>
      /^[^#\n]*\bpull_request_target\b/m.test(
        readFileSync(new URL(name, DIR), "utf8"),
      ),
    )
    assert.deepEqual(blocked, [])
  })
})
