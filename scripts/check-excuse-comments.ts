/**
 * Refuse comments that excuse a cut corner (rules: AGENTS.md "No excuse comments").
 *
 * A comment that justifies a cut corner, or a bare lint directive, is an
 * exception the agent grants itself and nobody reviews (see PATTERNS). Known limits go in docs/LIMITS.md;
 * a directive that must stay goes in .excuse-allowlist.json with a reason, an
 * issue and an expiry date.
 *
 * Run by `pnpm lint`.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type Allow = {
  path: string
  pattern: string
  reason: string
  issue: string
  expires: string
}
export type Hit = { path: string; line: number; text: string }

const PATTERNS = [
  /\bshortcut:/i,
  /\bsleep-ok:/i,
  /\bquick[- ]fix\b/i,
  /\bhack\b/i,
  /\bworkaround\b/i,
  /\bfor now\b/i,
  /\btemporar(y|ily) (fix|hack|workaround|until)\b/i,
  /\b(TODO|FIXME|XXX)\b(?!\s*\((#\d+|https?:))/,
  /\b(eslint|oxlint)-disable/,
  /@ts-(ignore|expect-error|nocheck)/,
]

/** The comment text on each line, skipping anything inside a string literal. */
export function comments(src: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = []
  let inBlock = false
  src.split("\n").forEach((raw, i) => {
    let text = ""
    let q: string | null = null
    for (let j = 0; j < raw.length; j++) {
      const c = raw[j]
      if (inBlock) {
        const end = raw.indexOf("*/", j)
        text += raw.slice(j, end < 0 ? raw.length : end)
        if (end < 0) break
        inBlock = false
        j = end + 1
        continue
      }
      if (q) {
        if (c === "\\") j++
        else if (c === q) q = null
        continue
      }
      if (c === '"' || c === "'" || c === "`") q = c
      else if (c === "/" && raw[j + 1] === "/") {
        text += raw.slice(j + 2)
        break
      } else if (c === "/" && raw[j + 1] === "*") {
        inBlock = true
        j++
      }
    }
    if (text.trim()) out.push({ line: i + 1, text })
  })
  return out
}

export function findExcuses(
  path: string,
  src: string,
  allow: Allow[],
  today = new Date().toISOString().slice(0, 10),
): Hit[] {
  const live = allow.filter((a) => a.path === path && a.expires >= today)
  return comments(src)
    .filter((c) => PATTERNS.some((p) => p.test(c.text)))
    .filter((c) => !live.some((a) => c.text.includes(a.pattern)))
    .map((c) => ({ path, line: c.line, text: c.text.trim() }))
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules"
      ? []
      : e.isDirectory()
        ? walk(join(dir, e.name))
        : [join(dir, e.name)],
  )
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const allowFile = join(root, ".excuse-allowlist.json")
  const allow: Allow[] = existsSync(allowFile)
    ? JSON.parse(readFileSync(allowFile, "utf8"))
    : []
  const bad = allow.filter(
    (a) =>
      !a.path ||
      !a.pattern ||
      !a.reason ||
      !a.issue ||
      !/^\d{4}-\d{2}-\d{2}$/.test(a.expires),
  )
  const files = ["src", "scripts", "tui"]
    .flatMap((d) => walk(join(root, d)))
    .filter(
      (f) =>
        /\.(ts|tsx|js|mjs)$/.test(f) &&
        !f.endsWith("check-excuse-comments.test.ts"),
    )
  const hits = files.flatMap((f) =>
    findExcuses(relative(root, f), readFileSync(f, "utf8"), allow),
  )
  for (const a of bad)
    console.error(
      `.excuse-allowlist.json: entry for ${a.path} needs path, pattern, reason, issue and expires (YYYY-MM-DD)`,
    )
  for (const h of hits)
    console.error(`${h.path}:${h.line}: excuse comment: ${h.text}`)
  if (bad.length || hits.length) {
    console.error(
      "Fix the code, or record the limit in docs/LIMITS.md. A directive that must stay goes in .excuse-allowlist.json.",
    )
    process.exit(1)
  }
}
