/**
 * Compares src/prices.ts with Anthropic's pricing page. Run by the `Prices`
 * workflow every day, so a price change turns a check red instead of making
 * every cost figure quietly wrong.
 */
import { pathToFileURL } from "node:url"
import { priceOf, PRICES_SOURCE } from "../src/prices.ts"

/** Models that must be on the page; a renamed or removed one needs a look. */
const IN_USE = [
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
]

const HEADER = [
  "Model",
  "Base input tokens",
  "5m cache writes",
  "1h cache writes",
  "Cache hits and refreshes",
  "Output tokens",
]

const cells = (line: string) =>
  line
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim())

/** Every difference between the page and the table; empty means they agree. */
export function comparePrices(
  page: string,
  inUse: readonly string[] = IN_USE,
): string[] {
  const lines = page.split("\n")
  const start = lines.findIndex((l) => cells(l).join("|") === HEADER.join("|"))
  if (start < 0) return ["the model price table is not on the page any more"]
  const problems: string[] = []
  const seen = new Set<string>()
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break
    const [name = "", ...prices] = cells(line)
    const m = /^Claude ([A-Z][a-z]+) (\d+)(?:\.(\d+))?/.exec(name)
    const listed = prices.map((c) =>
      Number(/^\$(\d+(?:\.\d+)?) \/ MTok/.exec(c)?.[1] ?? NaN),
    )
    if (!m || listed.length !== 5 || listed.some(Number.isNaN)) {
      problems.push(`cannot read this row: ${line}`)
      continue
    }
    const id = `claude-${m[1]!.toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}`
    seen.add(id)
    const p = priceOf(id, name.includes("over 100,000") ? 100_001 : 0)
    if (!p) {
      problems.push(`${id} is on the page and not in the table`)
      continue
    }
    const ours = [p.input, p.write5m, p.write1h, p.cacheRead, p.output]
    if (ours.some((v, i) => Math.abs(v - listed[i]!) > 1e-9))
      problems.push(
        `${name.split(" ([")[0]}: page ${listed.join(", ")}, table ${ours.join(", ")} (input, 5m write, 1h write, cache read, output)`,
      )
  }
  for (const id of inUse)
    if (!seen.has(id)) problems.push(`${id} is in use and not on the page`)
  return problems
}

async function main(): Promise<void> {
  const res = await fetch(PRICES_SOURCE, {
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`${PRICES_SOURCE}: HTTP ${res.status}`)
  const problems = comparePrices(await res.text())
  for (const p of problems) console.error(`check-prices: ${p}`)
  if (problems.length > 0) process.exit(1)
  console.log(`check-prices: the table matches ${PRICES_SOURCE}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main()
