/**
 * Drift test for docs/state-machines and docs/workflows.
 *
 * The pages are derived from the code. This fails when a credential state, selection tier,
 * strategy or cap mode in the code is missing from its page, when a page draws a state the
 * code does not have, when a backticked `name()` no longer exists in src/, when an index
 * does not link a page, when AGENTS.md loses the pointers, or when a `file:line` cite
 * points past the end of its file.
 *
 * shortcut: cites are checked for existence and range, not content, so a cite shifted by an
 * edit still passes while it stays inside the file; upgrade to symbol cites if that bites.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const SM = "docs/state-machines"
const WF = "docs/workflows"
const pages = (dir: string) =>
  readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".md"))
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )

const unionMembers = (src: string, name: string): string[] => {
  const m = new RegExp(`type ${name} =((?:\\s*\\|?\\s*"[\\w-]+")+)`).exec(src)
  assert.ok(m, `type ${name} not found: the extractor drifted from the code`)
  return [...m[1].matchAll(/"([\w-]+)"/g)].map((x) => x[1])
}

const diagramNodes = (page: string): Set<string> => {
  const body = /stateDiagram-v2([\s\S]*?)```/.exec(read(page))?.[1] ?? ""
  const nodes = new Set<string>()
  for (const [, a, b] of body.matchAll(/^\s*(\[\*\]|\w+) --> (\[\*\]|\w+)/gm)) {
    nodes.add(a)
    nodes.add(b)
  }
  nodes.delete("[*]")
  return nodes
}

test("credential states in code are exactly the diagram's states", () => {
  const code = unionMembers(read("src/balance/balancer.ts"), "CredentialState")
  const page = `${SM}/credential-state.md`
  assert.deepEqual([...diagramNodes(page)].sort(), [...code].sort())
  for (const s of code)
    assert.ok(read(page).includes(`\`${s}\``), `${page} lacks ${s}`)
})

test("selection tiers in code are exactly the ladder's tiers", () => {
  const pools = [
    ...read("src/balance/balancer.ts").matchAll(/pool: "([\w-]+)"/g),
  ].map((m) => m[1])
  assert.ok(pools.length >= 4, "the tier extractor drifted from the code")
  const page = `${SM}/selection-tier.md`
  const drawn = [...diagramNodes(page)]
    .filter((n) => n !== "configured_pool")
    .map((n) => n.replaceAll("_", "-"))
  assert.deepEqual(drawn.sort(), [...new Set(pools)].sort())
  const text = read(page)
  const config = read("src/config.ts")
  const named = [
    ...unionMembers(config, "BalanceStrategy"),
    ...unionMembers(config, "CapMode"),
  ]
  for (const s of [...pools, ...named])
    assert.ok(text.includes(`\`${s}\``), `${page} lacks ${s}`)
})

test("every named function exists in src", () => {
  const src = walk(join(ROOT, "src"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n")
  let seen = 0
  for (const dir of [SM, WF]) {
    for (const p of pages(dir)) {
      for (const [, name] of read(`${dir}/${p}`).matchAll(/`(\w+)\(\)`/g)) {
        seen++
        assert.ok(
          new RegExp(`\\b${name}\\b`).test(src),
          `${dir}/${p}: ${name}() is not in src/`,
        )
      }
    }
  }
  assert.ok(seen >= 5, "the function extractor drifted from the pages")
})

test("indexes link every page and AGENTS.md points here", () => {
  for (const dir of [SM, WF]) {
    const readme = read(`${dir}/README.md`)
    for (const p of pages(dir).filter((f) => f !== "README.md")) {
      assert.ok(
        readme.includes(`(${p})`),
        `${dir}/README.md does not link ${p}`,
      )
    }
  }
  const agents = read("AGENTS.md")
  for (const needle of [
    "docs/state-machines",
    "docs/workflows",
    "pnpm run graph",
  ]) {
    assert.ok(agents.includes(needle), `AGENTS.md must mention ${needle}`)
  }
})

test("cites resolve inside their file", () => {
  let seen = 0
  for (const dir of [SM, WF]) {
    for (const p of pages(dir)) {
      const text = read(`${dir}/${p}`)
      for (const [, file, lines] of text.matchAll(
        /`((?:src|scripts)\/[\w./-]+\.ts):(\d[\d,-]*)`/g,
      )) {
        const size = read(file).split("\n").length
        for (const n of lines.match(/\d+/g) ?? []) {
          seen++
          assert.ok(
            Number(n) <= size,
            `${dir}/${p}: ${file}:${lines} is past the end (${size} lines)`,
          )
        }
      }
    }
  }
  assert.ok(seen >= 30, "the cite extractor drifted from the pages")
})
