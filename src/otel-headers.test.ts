import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { sanitize } from "./config.ts"
import { Exporter, readHeadersFile } from "./otel.ts"
import { Spool } from "./spool.ts"

const SECRET = "s3cr3t-token=="
const dir = mkdtempSync(join(tmpdir(), "otel-headers-"))
const file = (name: string, body: string, mode: number): string => {
  const p = join(dir, name)
  writeFileSync(p, body)
  chmodSync(p, mode)
  return p
}

describe("otel.lanes", () => {
  const lanes = (v: unknown) =>
    sanitize({ otel: { endpoint: "http://h", lanes: v } }).otel?.lanes

  it("keeps short names and drops what would make a bad label", () => {
    assert.deepEqual(lanes({ ses_a: "docs", ses_b: "Not A Name", ses_c: 1 }), {
      ses_a: "docs",
    })
    assert.equal(lanes(undefined), undefined)
  })

  it("keeps at most 30 names, and every session of a kept name", () => {
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`ses_${i}`, `lane-${i}`]),
    )
    const kept = lanes({ ...many, ses_again: "lane-0" }) ?? {}
    assert.equal(new Set(Object.values(kept)).size, 30)
    assert.equal(kept.ses_again, "lane-0")
  })
})

describe("otel.headersFile", () => {
  it("is kept by the config parser", () => {
    assert.deepEqual(
      sanitize({ otel: { endpoint: "http://h", headersFile: "/x" } }).otel,
      { endpoint: "http://h", headersFile: "/x" },
    )
  })

  it("parses k=v pairs, URL-decodes values and keeps = inside a value", () => {
    const p = file(
      "ok",
      `Authorization=Bearer%20${SECRET}, X-Org = a%2Cb\n`,
      0o600,
    )
    assert.deepEqual(readHeadersFile(p), {
      headers: { Authorization: `Bearer ${SECRET}`, "X-Org": "a,b" },
    })
  })

  it("sends the file's headers, which win over literal ones", async () => {
    const p = file("send", `Authorization=Bearer ${SECRET}`, 0o600)
    const seen: Record<string, string>[] = []
    const ex = new Exporter(
      () => ({
        endpoint: "http://otel.example.com:4318",
        headers: { Authorization: "literal", "X-Keep": "1" },
        headersFile: p,
      }),
      async (_u: string, init: RequestInit) =>
        void seen.push(init.headers as Record<string, string>),
      60_000,
    )
    ex.add({ name: "x", start: 0, end: 1, attrs: {} })
    await ex.flush()
    assert.equal(seen[0]?.Authorization, `Bearer ${SECRET}`)
    assert.equal(seen[0]?.["X-Keep"], "1")
  })

  it("refuses a file group or others can read, without naming the value", async () => {
    const p = file("open", `Authorization=Bearer ${SECRET}`, 0o640)
    const r = readHeadersFile(p)
    assert.equal(r.headers, undefined)
    assert.match(r.problem ?? "", /group or others/)
    assert.ok(!r.problem?.includes(SECRET))
    let posts = 0
    const ex = new Exporter(
      () => ({ endpoint: "http://otel.example.com", headersFile: p }),
      async () => void posts++,
      60_000,
    )
    ex.add({ name: "x", start: 0, end: 1, attrs: {} })
    await ex.flush()
    assert.equal(posts, 0)
  })

  it("refuses a malformed pair, without naming the value", () => {
    const p = file("bad", `Authorization:Bearer ${SECRET}`, 0o600)
    const r = readHeadersFile(p)
    assert.equal(r.headers, undefined)
    assert.match(r.problem ?? "", /malformed/)
    assert.ok(!r.problem?.includes(SECRET))
  })

  it("keeps the value out of the spool and errors when the collector answers 401", async () => {
    const p = file("401", `Authorization=Bearer ${SECRET}`, 0o600)
    const spool = new Spool(join(dir, "spool.jsonl"))
    const ex = new Exporter(
      () => ({ endpoint: "http://otel.example.com", headersFile: p }),
      async () => ({ status: 401 }),
      60_000,
      spool,
    )
    ex.add({ name: "x", start: 0, end: 1, attrs: {} })
    await ex.flush()
    const ex2 = new Exporter(
      () => ({ endpoint: "http://otel.example.com", headersFile: p }),
      async (_u: string, init: RequestInit) => {
        throw new Error(JSON.stringify(init.headers))
      },
      60_000,
      spool,
    )
    ex2.add({ name: "y", start: 0, end: 1, attrs: {} })
    await ex2.flush()
    let text = ""
    try {
      text = readFileSync(spool.path, "utf8")
    } catch {}
    assert.ok(!text.includes(SECRET))
  })
})

describe("spooled batches", () => {
  const queued = JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [{ name: "t", status: { code: 2, message: "cat /secret" } }],
          },
        ],
      },
    ],
  })
  for (const [errorText, message] of [
    [undefined, undefined],
    [true, "cat /secret"],
  ] as const)
    it(`replays old error text only when errorText is true (${errorText})`, async () => {
      const spool = new Spool(
        join(mkdtempSync(join(tmpdir(), "otel-replay-")), "spool.jsonl"),
      )
      spool.append(queued)
      const posted: string[] = []
      const ex = new Exporter(
        () => ({ endpoint: "http://otel.example.com", errorText }),
        async (_url: string, init: RequestInit) => {
          posted.push(String(init.body))
          return { status: 200 }
        },
        60_000,
        spool,
      )
      ex.add({ name: "x", start: 0, end: 1, attrs: {} })
      await ex.flush()
      const status = JSON.parse(posted[0]!).resourceSpans[0].scopeSpans[0]
        .spans[0].status
      assert.equal(status.message, message)
      assert.equal(status.code, 2)
    })
})
