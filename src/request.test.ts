import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  buildRequestHeaders,
  buildRequestUrl,
  fetchWithRetry,
} from "./request.ts"

describe("request", () => {
  it("asks for the beta form of messages only", () => {
    assert.equal(
      String(buildRequestUrl("https://x.test/v1/messages")),
      "https://x.test/v1/messages?beta=true",
    )
    assert.equal(
      String(buildRequestUrl("https://x.test/v1/models")),
      "https://x.test/v1/models",
    )
  })

  it("puts the login in and a caller's key out", () => {
    const h = buildRequestHeaders(
      "https://x.test/v1/messages",
      { headers: { "x-api-key": "job", "anthropic-beta": "own-beta" } },
      "tok",
      "claude-opus-4-5",
    )
    assert.equal(h.get("authorization"), "Bearer tok")
    assert.equal(h.get("x-api-key"), null)
    assert.match(h.get("anthropic-beta") ?? "", /own-beta/)
  })

  it("waits out a short refusal and hands on a long one", async () => {
    const answers = (retryAfter: string) => {
      let calls = 0
      const f = (async () => {
        calls++
        return calls === 1
          ? new Response("", {
              status: 429,
              headers: { "retry-after": retryAfter },
            })
          : new Response("ok")
      }) as typeof fetch
      return { f, calls: () => calls }
    }
    const short = answers("0")
    assert.equal(
      (await fetchWithRetry("https://x.test", {}, 3, short.f)).status,
      200,
    )
    assert.equal(short.calls(), 2)
    const long = answers("3600")
    assert.equal(
      (await fetchWithRetry("https://x.test", {}, 3, long.f)).status,
      429,
    )
    assert.equal(long.calls(), 1)
  })
})
