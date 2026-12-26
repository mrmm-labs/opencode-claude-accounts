import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { upstreamOf } from "./main.ts"

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url))

/** Short, so the socket path fits what macOS allows. */
const folder = () => mkdtempSync("/tmp/door-")

function start(dir: string, home = dir, node: string[] = []) {
  return spawn(
    process.execPath,
    [
      ...node,
      "--experimental-strip-types",
      MAIN,
      join(dir, "s"),
      "http://127.0.0.1:9",
    ],
    { env: { HOME: home, PATH: "/usr/bin:/bin" } },
  )
}

const call = (dir: string, method: string, path: string, body?: unknown) =>
  new Promise<{ status: number; text: string }>((done, fail) => {
    const req = request(
      { socketPath: join(dir, "s"), method, path },
      async (res) => {
        let text = ""
        for await (const c of res) text += String(c)
        done({ status: res.statusCode ?? 0, text })
      },
    )
    req.on("error", fail)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })

describe("the door as a process", () => {
  it("reads its settings from the socket's folder too", async () => {
    const dir = folder()
    writeFileSync(join(dir, "claude-auth.jsonc"), '{"door":{"nope":1}}')
    const p = start(dir, folder())
    let err = ""
    p.stderr.on("data", (c) => (err += String(c)))
    // A door that took the settings would run on.
    p.stdout.on("data", () => p.kill())
    const [code] = await once(p, "close")
    assert.equal(code, 1)
    assert.match(err, /door\.nope: unknown setting/)
  })

  it("does not start on settings beside the socket that do not count whole", async () => {
    const door = '"door":{"accounts":{},"runMinutes":5}'
    for (const [files, why] of [
      [{ "claude-auth.jsonc": `{${door} oops}` }, /cannot be read/],
      [{ "claude-auth.jsonc": "null" }, /no door section/],
      [{ "claude-auth.jsonc": '{"runMinutes":5}' }, /no door section/],
      [
        { "claude-auth.jsonc": '{"runMinutes":5,"door":{"accounts":{}}}' },
        /belongs in its door section/,
      ],
      [
        {
          "claude-auth.jsonc": `{${door}}`,
          "claude-auth.json": '{"door":{"accounts":{}}}',
        },
        /other settings override/,
      ],
    ] as Array<[Record<string, string>, RegExp]>) {
      const dir = folder()
      for (const [f, text] of Object.entries(files)) {
        writeFileSync(join(dir, f), text)
      }
      const p = start(dir, folder())
      let err = ""
      p.stderr.on("data", (c) => (err += String(c)))
      p.stdout.on("data", () => p.kill())
      const [code] = await once(p, "close")
      assert.equal(code, 1, String(why))
      assert.match(err, why)
    }
  })
  it("opens and closes jobs over its socket", async () => {
    const dir = folder()
    const p = start(dir)
    try {
      const [line] = (await once(p.stdout, "data")) as [Buffer]
      assert.equal(String(line), "ready\n")
      const opened = await call(dir, "POST", "/jobs", {
        job: "j/1",
        models: ["m"],
      })
      assert.equal(opened.status, 200)
      const { baseURL, pass } = JSON.parse(opened.text)
      const ask = () =>
        fetch(`${baseURL}/messages`, {
          method: "POST",
          headers: { "x-api-key": pass },
          body: '{"model":"m"}',
        })
      const res = await ask()
      assert.equal(res.status, 403)
      assert.equal(res.headers.get("x-door-login"), "missing")

      const bad = await call(dir, "POST", "/jobs", { job: "j", models: [] })
      assert.equal(bad.status, 400)
      assert.match(bad.text, /models it may use/)

      const closed = await call(dir, "DELETE", "/jobs/j%2F1")
      assert.equal(closed.status, 204)
      await assert.rejects(ask())
    } finally {
      p.kill()
    }
    const [code] = await once(p, "exit")
    assert.equal(code, 0)
  })

  it("starts on Node 22 only, and says so", async () => {
    const dir = folder()
    const other =
      'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"24.1.0"}})'
    const p = start(dir, dir, ["--import", other])
    let err = ""
    p.stderr.on("data", (c) => (err += String(c)))
    p.stdout.on("data", () => p.kill())
    const [code] = await once(p, "close")
    assert.equal(code, 1)
    assert.equal(err.trim(), "door: needs Node 22, this is Node 24.1.0")
  })

  it("does not start in a folder others can open", async () => {
    const dir = folder()
    chmodSync(dir, 0o755)
    const p = start(dir)
    let err = ""
    p.stderr.on("data", (c) => (err += String(c)))
    const [code] = await once(p, "close")
    assert.equal(code, 1)
    assert.match(err, /owner only/)
  })

  it("sends a login only over TLS or to this machine", () => {
    assert.equal(upstreamOf("https://example.com/x"), "https://example.com")
    assert.throws(() => upstreamOf("http://example.com"), /https/)
    assert.throws(() => upstreamOf("http://127.0.0.1.example.com"), /https/)
  })
})
