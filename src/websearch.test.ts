import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { AGENT_HEADER, SESSION_HEADER } from "./balance/sessions.ts"
import { transformBody } from "./transforms.ts"
import { parseSearch, searchWeb } from "./websearch.ts"

const found = {
  type: "web_search_tool_result",
  content: [
    { url: "https://a.test", title: "A", page_age: "December 8, 2026" },
    { url: "https://b.test", title: "B", page_age: "3 days ago" },
    { url: "https://a.test", title: "A again" },
  ],
}
const answer = [
  { type: "text", text: "I'll search." },
  found,
  { type: "text", text: "Version " },
  {
    type: "text",
    text: "1.2 is out.",
    citations: [{ url: "https://b.test", cited_text: "1.2 released" }],
  },
]

describe("web search", () => {
  it("sends the search through the given fetch, labelled for the usage records", async () => {
    let sent: RequestInit = {}
    const results = await searchWeb(
      async (_url, init) => {
        sent = init
        return Response.json({ content: answer })
      },
      "latest version",
      new AbortController().signal,
      "ses_1",
    )
    const headers = new Headers(sent.headers)
    assert.equal(headers.get(AGENT_HEADER), "websearch")
    assert.equal(headers.get(SESSION_HEADER), "ses_1")
    assert.match(String(sent.body), /latest version/)
    assert.deepEqual(
      results.map((r) => r.url),
      ["https://a.test", "https://b.test"],
    )
  })

  it("puts the summary first, keeps quotes per page and drops unreadable dates", () => {
    const [a, b] = parseSearch(answer)
    assert.equal(
      a?.content,
      "Summary of all results, written by Claude: Version 1.2 is out.",
    )
    assert.equal(a?.time.published, Date.parse("December 8, 2026"))
    assert.equal(b?.content, "1.2 released")
    assert.deepEqual(b?.time, {})
  })

  it("fails loudly on a refused request and on a search error", async () => {
    await assert.rejects(
      searchWeb(
        async () => new Response("quota", { status: 429 }),
        "q",
        new AbortController().signal,
      ),
      /HTTP 429 quota/,
    )
    assert.throws(
      () =>
        parseSearch([
          {
            type: "web_search_tool_result",
            content: { error_code: "max_uses_exceeded" },
          },
        ]),
      /max_uses_exceeded/,
    )
  })

  it("keeps the exact name of Anthropic's own tools and still renames ours", () => {
    const body = JSON.parse(
      transformBody(
        JSON.stringify({
          model: "claude-haiku-5-5",
          tools: [
            { type: "web_search_20250305", name: "web_search" },
            { type: "custom", name: "read" },
            { name: "shell" },
          ],
          messages: [{ role: "user", content: "hi" }],
        }),
      ) as string,
    ) as { tools: Array<{ name: string }> }
    assert.deepEqual(
      body.tools.map((t) => t.name),
      ["web_search", "mcp_Read", "mcp_Shell"],
    )
  })
})
