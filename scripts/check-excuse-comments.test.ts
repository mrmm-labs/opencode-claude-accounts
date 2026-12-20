import assert from "node:assert/strict"
import { test } from "node:test"
import { findExcuses } from "./check-excuse-comments.ts"

const none: never[] = []

test("flags inline self-exemption markers and excuse wording in comments", () => {
  const src = [
    "// shortcut: full scan, fix later",
    "/** sleep-ok: CI is slow */",
    "/* quick fix until the API settles */",
    "x() // hack around the race",
    "// TODO make this faster",
    "// for now we skip the check",
    "// eslint-disable-next-line no-any",
    "// @ts-ignore",
  ].join("\n")
  assert.deepEqual(
    findExcuses("a.ts", src, none).map((h) => h.line),
    [1, 2, 3, 4, 5, 6, 7, 8],
  )
})

test("passes doc comments, linked TODOs and comment-looking strings", () => {
  const src = [
    "/** Returns the serving account. */",
    "// TODO(#42) split the store",
    'const s = "// shortcut: not a comment"',
    "const u = `http://hack.example` // a url",
    "// Write through a temporary file and rename into place.",
  ].join("\n")
  assert.deepEqual(findExcuses("a.ts", src, none), [])
})

test("an allowlist entry exempts its path and pattern only", () => {
  const allow = [
    {
      path: "a.ts",
      pattern: "eslint-disable",
      reason: "r",
      issue: "#1",
      expires: "2099-01-01",
    },
  ]
  const src = "// eslint-disable-next-line x\n// hack"
  assert.deepEqual(
    findExcuses("a.ts", src, allow).map((h) => h.line),
    [2],
  )
  assert.equal(findExcuses("b.ts", src, allow).length, 2)
})

test("an expired allowlist entry no longer exempts", () => {
  const allow = [
    {
      path: "a.ts",
      pattern: "hack",
      reason: "r",
      issue: "#1",
      expires: "2000-01-01",
    },
  ]
  assert.equal(findExcuses("a.ts", "// hack", allow).length, 1)
})
