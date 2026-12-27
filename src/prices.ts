/**
 * Anthropic list prices, USD per million tokens. The one table the telemetry
 * cost, cache statistics, advice and capacity prior all read.
 * `scripts/check-prices.ts` compares it with the source every day in CI.
 */
export const PRICES_SOURCE =
  "https://platform.claude.com/docs/en/about-claude/pricing.md"

/** The day the table was last compared by hand with the source; names the table in spend records. */
export const PRICES_VERSION = "2026-12-27"

export type Price = {
  input: number
  output: number
  cacheRead: number
  write5m: number
  write1h: number
}

const price = (input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheRead,
  write5m: input * 1.25,
  write1h: input * 2,
})

/** `from` is major * 100 + minor: the first version charged that price. */
type Row = { from: number; price: Price; above100k?: Price }

const FABLE: Row[] = [
  { from: 500, price: price(10, 50, 1) },
  { from: 501, price: price(10, 50, 0.25) },
  { from: 502, price: price(8, 40, 0.2) },
]

const TABLE: Record<string, Row[]> = {
  opus: [
    { from: 0, price: price(15, 75, 1.5) },
    { from: 405, price: price(5, 25, 0.5) },
    { from: 505, price: price(4, 20, 0.2) },
  ],
  sonnet: [
    { from: 0, price: price(3, 15, 0.3) },
    { from: 500, price: price(2, 10, 0.2) },
    { from: 505, price: price(2, 10, 0.1) },
  ],
  haiku: [
    { from: 0, price: price(0.8, 4, 0.08) },
    { from: 405, price: price(1, 5, 0.1) },
    {
      from: 505,
      price: price(0.1, 0.5, 0.01),
      above100k: price(0.5, 2.5, 0.05),
    },
  ],
  fable: FABLE,
  mythos: FABLE,
}

// A one or two digit group is a version; an eight digit one is a release date.
const NEW_STYLE =
  /(opus|sonnet|haiku|fable|mythos)(?:-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?)?/
const OLD_STYLE = /claude-(\d)(?:-(\d))?-(opus|sonnet|haiku)/

/**
 * The price of one request to `model`, or undefined for a model that is not
 * Anthropic's. `context` is the whole prompt, cached or not. A version newer
 * than the table, or a bare family name, takes the family's newest price.
 */
export function priceOf(model: string, context = 0): Price | undefined {
  const id = model.toLowerCase()
  const old = OLD_STYLE.exec(id)
  const found = old ? [old[3], old[1], old[2]] : NEW_STYLE.exec(id)?.slice(1)
  if (!found) return undefined
  const [family, major, minor] = found
  const rows = TABLE[family!]!
  const version = major ? Number(major) * 100 + Number(minor ?? 0) : Infinity
  const row = rows.filter((r) => r.from <= version).pop() ?? rows[0]!
  return context > 100_000 ? (row.above100k ?? row.price) : row.price
}

/** A cache read as a fraction of a fresh input token; 0.1 when unknown. */
export function cacheReadRatio(model: string): number {
  const p = priceOf(model)
  return p ? p.cacheRead / p.input : 0.1
}
