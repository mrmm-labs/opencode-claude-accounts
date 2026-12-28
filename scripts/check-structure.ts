/**
 * Enforce the rules in AGENTS.md.
 *
 * Written because a convention that is only documented is a convention that
 * rots.
 *
 * Run by `pnpm lint`, so it fails before a commit rather than after a merge.
 */
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SRC = join(ROOT, "src")

const problems: string[] = []
const notes: string[] = []

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )
}

const all = walk(SRC).filter((f) => f.endsWith(".ts"))
const rel = (f: string) => relative(SRC, f).split("\\").join("/")
const prod = all.filter((f) => !f.endsWith(".test.ts"))

// --- rule 2: every production module has a test beside it ------------------
// Barrels have nothing of their own to test. ui/tools.ts is thin glue over the
// SDK: everything decidable was extracted to ui/tools-format.ts, which IS
// tested, precisely because importing tools.ts would pull the SDK into a test
// graph and cancel subtests.
const EXEMPT = new Set([
  "index.ts",
  "balance/index.ts",
  "ui/index.ts",
  "ui/tools.ts",
])
for (const f of prod) {
  const r = rel(f)
  if (EXEMPT.has(r)) continue
  const testPath = f.replace(/\.ts$/, ".test.ts")
  if (!all.includes(testPath)) {
    problems.push(`${r}: no ${r.replace(/\.ts$/, ".test.ts")} beside it`)
  }
}

// --- rule 3: the SDK may only be imported for a value dynamically ----------
for (const f of prod) {
  const text = readFileSync(f, "utf-8")
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.includes("@opencode-ai/plugin")) continue
    const isType = /^\s*import\s+type\b/.test(line)
    const isDynamic = line.includes("await import") || line.includes("import(")
    const isComment = /^\s*(\/\/|\*|\/\*)/.test(line)
    // ui/tools.ts is loaded by a dynamic import in index.ts and by nothing
    // else, so its own static import cannot reach a statically-loaded graph.
    // The rule is about reachability, and this file is the boundary.
    const isDynamicOnlyModule = rel(f) === "ui/tools.ts"
    if (!isType && !isDynamic && !isComment && !isDynamicOnlyModule) {
      problems.push(
        `${rel(f)}:${i + 1}: static value import of @opencode-ai/plugin — it lands in every test's module graph and cancels subtests. Use a dynamic import.`,
      )
    }
  }
}

// --- rule 5: log payloads stay flat, because redaction is shallow ----------
for (const f of prod) {
  const text = readFileSync(f, "utf-8")
  for (const [i, line] of text.split("\n").entries()) {
    if (
      /\blog\([^)]*\{[^}]*\.\.\./.test(line) &&
      /cred|token|account:/i.test(line)
    ) {
      problems.push(
        `${rel(f)}:${i + 1}: spreads a credential-bearing object into a log payload — redaction is by key name at the top level only.`,
      )
    }
  }
}

// --- rule 6: the mounted token is read in one place, which only reads -------
// An allowlist: a new way to write a file cannot slip past it.
const TOKEN_MODULE = "token-file.ts"
const FS_READS = new Set([
  "accessSync",
  "constants",
  "existsSync",
  "readFile",
  "readFileSync",
  "stat",
  "statSync",
])
for (const f of prod) {
  const text = readFileSync(f, "utf-8")
  if (rel(f) !== TOKEN_MODULE) {
    if (text.includes("CLAUDE_CODE_OAUTH_TOKEN_FILE")) {
      problems.push(
        `${rel(f)}: names CLAUDE_CODE_OAUTH_TOKEN_FILE — only ${TOKEN_MODULE} reads the mounted token.`,
      )
    }
    continue
  }
  for (const m of text.matchAll(
    /\b(?:import|export)\s+([^"';]*?)\s*from\s*["'](?:node:)?(fs|fs\/promises|child_process|cluster|worker_threads)["']/g,
  )) {
    const [, clause = "", source = ""] = m
    const names = /^(?:type\s+)?\{([^}]*)\}$/.exec(clause)?.[1]
    const readsOnly =
      source.startsWith("fs") &&
      names !== undefined &&
      names
        .split(",")
        .map((n) => n.trim().split(/\s+as\s+/)[0]!)
        .every((n) => n === "" || FS_READS.has(n))
    if (!readsOnly) {
      problems.push(
        `${TOKEN_MODULE}: imports "${clause}" from ${source} — it may not write files or start programs.`,
      )
    }
  }
  if (/\b(?:require|import)\s*\(/.test(text)) {
    problems.push(
      `${TOKEN_MODULE}: loads a module at run time — use static imports, which are checked.`,
    )
  }
}

for (const n of notes) console.log(`note: ${n}`)
if (problems.length === 0) {
  console.log(
    `structure: OK (${prod.length} modules, ${all.length - prod.length} test files)`,
  )
  process.exit(0)
}
console.error(`\nstructure: ${problems.length} problem(s)\n`)
for (const p of problems) console.error(`  - ${p}`)
console.error("\nRules and their reasons: AGENTS.md\n")
process.exit(1)
