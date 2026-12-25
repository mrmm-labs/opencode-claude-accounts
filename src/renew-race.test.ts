import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

/** One process that holds an old login and renews it. */
const CHILD = `
const { renewAccount, refreshViaOAuth } = await import(process.env.CREDENTIALS)
const { readCredentialsFile } = await import(process.env.KEYCHAIN)
const account = { label: "x", source: "file", credentials: readCredentialsFile() }
process.stdout.write("up")
await new Promise((go) => process.stdin.once("data", go))
const forced = process.env.FORCED === "1"
const got = renewAccount(account, forced ? Infinity : 60000, (t) =>
  refreshViaOAuth(t, process.env.TOKEN_URL))
process.stdout.write(JSON.stringify(got))
process.exit(0)
`

/**
 * A token server like the real one: each refresh token works once, and using
 * one ends every access token issued before.
 */
async function tokenServer() {
  let refresh = "r0"
  let requests = 0
  let refused = 0
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const c of req) body += String(c)
    requests++
    // Long enough for the other processes to run into the lock.
    await new Promise((r) => setTimeout(r, 300))
    if (new URLSearchParams(body).get("refresh_token") !== refresh) {
      refused++
      res.writeHead(400).end()
      return
    }
    refresh = `r${requests}`
    res.end(
      JSON.stringify({
        access_token: `a${requests}`,
        refresh_token: refresh,
        expires_in: 3600,
      }),
    )
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    seen: () => ({ requests, refused, refresh }),
    close: () => server.close(),
  }
}

async function race(processes: number, expiresAt: number, forced: boolean) {
  const home = mkdtempSync(join(tmpdir(), "renew-race-"))
  mkdirSync(join(home, ".claude"))
  const file = join(home, ".claude", ".credentials.json")
  writeFileSync(
    file,
    JSON.stringify({
      claudeAiOauth: { accessToken: "a0", refreshToken: "r0", expiresAt },
    }),
  )
  const server = await tokenServer()
  const children = Array.from({ length: processes }, () =>
    spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", CHILD],
      {
        env: {
          HOME: home,
          PATH: process.env.PATH,
          CREDENTIALS: new URL("./credentials.ts", import.meta.url).href,
          KEYCHAIN: new URL("./keychain.ts", import.meta.url).href,
          TOKEN_URL: server.url,
          FORCED: forced ? "1" : "0",
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    ),
  )
  try {
    // All of them hold the old login before any of them renews it.
    await Promise.all(children.map((c) => once(c.stdout, "data")))
    const results = children.map(async (c) => {
      let out = ""
      c.stdout.on("data", (d) => (out += String(d)))
      c.stdin.write("go")
      await once(c, "close")
      return JSON.parse(out) as { accessToken: string }
    })
    const got = await Promise.all(results)
    return {
      tokens: got.map((g) => g.accessToken),
      stored: JSON.parse(readFileSync(file, "utf8")).claudeAiOauth,
      server: server.seen(),
    }
  } finally {
    for (const c of children) c.kill()
    server.close()
  }
}

describe("processes that renew the same login at once", () => {
  for (const [name, expiresAt, forced] of [
    ["an expired login", 1000, false],
    ["a login the server refused", Date.now() + 3_600_000, true],
  ] as const) {
    it(`${name}: one renewal, and all hold the login that is stored`, async () => {
      const r = await race(3, expiresAt, forced)
      assert.deepEqual(r.server, { requests: 1, refused: 0, refresh: "r1" })
      assert.deepEqual(r.tokens, ["a1", "a1", "a1"])
      assert.equal(r.stored.accessToken, "a1")
      assert.equal(r.stored.refreshToken, "r1")
    })
  }
})
