/**
 * The mounted token file, driven through the plugin entry from end to end.
 *
 * Everything outside the process is replaced before the plugin is imported: the
 * folders, fetch, the programs it could start, and the platform, so that no
 * Keychain is ever read.
 */
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

const VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN_FILE"
const OTHER_LOGIN = "made-up-stored-login"
const API_KEY = "made-up-api-key"

const root = mkdtempSync(join(tmpdir(), "claude-token-file-"))
const home = join(root, "home")
const tokenFile = join(root, "mount", "token")
const claudeDir = join(home, ".claude")
const authJson = join(home, ".local", "share", "opencode", "auth.json")

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, "utf-8")
}

for (const key of Object.keys(process.env)) {
  if (/^(CLAUDE|ANTHROPIC)_/.test(key)) delete process.env[key]
}
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  TMPDIR: join(root, "tmp"),
  CLAUDE_CONFIG_DIR: claudeDir,
  ANTHROPIC_API_KEY: API_KEY,
})
mkdirSync(join(root, "tmp"), { recursive: true })
put(
  join(home, ".config", "opencode", "claude-auth.jsonc"),
  JSON.stringify({ debug: true, captureRequests: "full" }),
)

// The Keychain is only read on macOS; elsewhere the login is a file.
Object.defineProperty(process, "platform", { value: "linux" })

const spawned: string[] = []
for (const name of [
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
] as const) {
  Object.assign(childProcess, {
    [name]: (...args: unknown[]) => {
      spawned.push(`${name} ${String(args[0])}`)
      throw new Error("no program may be started in this test")
    },
  })
}
syncBuiltinESMExports()

const printed: string[] = []
for (const name of ["log", "info", "warn", "error", "debug"] as const) {
  console[name] = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "))
  }
}

// The 30 second cache is crossed by moving the clock, not by waiting.
const realNow = Date.now
let skew = 0
Date.now = () => realNow() + skew

type Sent = {
  url: string
  authorization: string | null
  apiKey: string | null
}
let sent: Sent[] = []
let answer: (request: Sent) => number = () => 200
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  )
  const request = {
    url: input instanceof Request ? input.url : String(input),
    authorization: headers.get("authorization"),
    apiKey: headers.get("x-api-key"),
  }
  sent.push(request)
  const status = answer(request)
  return new Response(JSON.stringify({ status }), {
    status,
    headers: { "content-type": "application/json" },
  })
}) as typeof fetch

const { ClaudeAuthPlugin } = await import("./index.ts")

type Loaded = {
  fetch?: (input: string, init: RequestInit) => Promise<Response>
}
type Hooks = {
  auth: {
    methods: unknown[]
    loader: (
      getAuth: () => Promise<unknown>,
      provider: unknown,
    ) => Promise<Loaded>
  }
}

let token = ""
let run = 0
let toasts: string[] = []

const bearer = (value: string) => `Bearer ${value}`

async function start(): Promise<Hooks> {
  const client = {
    tui: {
      showToast: async (input: unknown) => {
        toasts.push(JSON.stringify(input))
        return true
      },
    },
    session: {},
  }
  return (await ClaudeAuthPlugin({
    client,
    directory: root,
    worktree: root,
  } as never)) as unknown as Hooks
}

async function connect(auth: unknown = { type: "oauth" }) {
  const hooks = await start()
  const loaded = await hooks.auth?.loader(async () => auth, { models: {} })
  const send = loaded?.fetch
  assert.ok(send, "the plugin left the provider to OpenCode's own login")
  return () =>
    send("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": API_KEY },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 8,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
}

/** The error as the caller sees it, whether thrown or returned. */
async function failure(send: () => Promise<Response>): Promise<string> {
  try {
    const response = await send()
    assert.ok(!response.ok, `expected a failure, got ${response.status}`)
    return await response.text()
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err
    return err instanceof Error ? err.message : String(err)
  }
}

function filesHolding(text: string, dir: string = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return filesHolding(text, path)
    if (!entry.isFile() || path === tokenFile) return []
    return readFileSync(path, "utf-8").includes(text) ? [path] : []
  })
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

describe("mounted token file", () => {
  beforeEach(() => {
    // Past every cache the previous test filled.
    skew += 3_600_000
    token = `made-up-mounted-${++run}`
    sent = []
    spawned.length = 0
    printed.length = 0
    toasts = []
    answer = () => 200
    process.env[VARIABLE] = tokenFile
    rmSync(tokenFile, { force: true, recursive: true })
    put(tokenFile, `${token}\n`)
    put(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: OTHER_LOGIN,
          refreshToken: "made-up-refresh",
          expiresAt: realNow() + 1_000 * 3_600_000,
        },
      }),
    )
    put(authJson, "{}")
  })

  after(() => {
    globalThis.fetch = realFetch
    Date.now = realNow
    rmSync(root, { recursive: true, force: true })
  })

  it("sends the token from the file, not the stored login or the API key", async () => {
    const send = await connect()
    assert.equal((await send()).status, 200)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.authorization, bearer(token))
    assert.equal(sent[0]!.apiKey, null)
  })

  it("sends the token when OpenCode holds an API key", async () => {
    const send = await connect({ type: "api", key: API_KEY })
    await send()
    assert.equal(sent[0]!.authorization, bearer(token))
    assert.equal(sent[0]!.apiKey, null)
  })

  it("returns the 401 without a renewal or another program", async () => {
    const send = await connect()
    answer = () => 401
    assert.equal((await send()).status, 401)
    assert.deepEqual(
      sent.map((s) => s.authorization),
      [bearer(token)],
    )
    assert.deepEqual(spawned, [])
  })

  it("reports a refused token as expired or revoked", async () => {
    const send = await connect()
    answer = () => 401
    const response = await send()
    const reports = [await response.text(), ...toasts, ...printed].join("\n")
    assert.match(reports, /expired or revoked/i)
  })

  it("retries once with the new token when the file changed by the 401", async () => {
    const send = await connect()
    const next = `${token}-next`
    answer = (request) => {
      if (request.authorization !== bearer(token)) return 200
      put(tokenFile, next)
      return 401
    }
    assert.equal((await send()).status, 200)
    assert.deepEqual(
      sent.map((s) => s.authorization),
      [bearer(token), bearer(next)],
    )
    assert.deepEqual(spawned, [])
  })

  it("picks up a new token within 30 seconds", async () => {
    const send = await connect()
    await send()
    const next = `${token}-next`
    put(tokenFile, next)
    skew += 30_001
    await send()
    assert.deepEqual(
      sent.map((s) => s.authorization),
      [bearer(token), bearer(next)],
    )
  })

  it("stops sending within 30 seconds of the file being removed", async () => {
    const send = await connect()
    await send()
    rmSync(tokenFile)
    skew += 30_001
    assert.match(await failure(send), new RegExp(VARIABLE))
    assert.equal(sent.length, 1)
  })

  it("leaves no copy of the token in a file or on the console", async () => {
    const send = await connect()
    await send()
    answer = () => 401
    await send()
    const { initLogger } = await import("./logger.ts")
    initLogger()
    await settle()
    assert.equal(sent[0]!.authorization, bearer(token))
    assert.deepEqual(filesHolding(token), [])
    assert.ok(![...printed, ...toasts].join("\n").includes(token))
    assert.equal(readFileSync(tokenFile, "utf-8"), `${token}\n`)
  })

  it("keeps the token from hooks and ignores the login they set", async () => {
    const seen: string[] = []
    const replace = (headers: Headers) => {
      seen.push(JSON.stringify([...headers]))
      headers.set("authorization", "Bearer made-up-hook-login")
      headers.set("x-api-key", "made-up-hook-key")
    }
    const registry = globalThis as unknown as Record<string, unknown>
    registry.__claudeAccountsHooks = {
      before: [(request: { headers: Headers }) => replace(request.headers)],
      response: [
        async (
          _response: Response,
          context: {
            headers: Headers
            body: Record<string, unknown>
            resend: (body: Record<string, unknown>) => Promise<Response>
          },
        ) => {
          replace(context.headers)
          return context.resend(context.body)
        },
      ],
    }
    try {
      const send = await connect()
      await send()
    } finally {
      delete registry.__claudeAccountsHooks
    }
    assert.equal(seen.length, 2)
    assert.ok(!seen.join("\n").includes(token), "a hook saw the token")
    assert.equal(sent.length, 2)
    for (const request of sent) {
      assert.equal(request.authorization, bearer(token))
      assert.equal(request.apiKey, null)
    }
  })

  it("offers no connect dialog in OpenCode 1", async () => {
    const hooks = await start()
    assert.deepEqual(hooks.auth?.methods ?? [], [])
  })

  it("offers no connect dialog in OpenCode 2", async () => {
    const { setup } = await import("./v2.ts")
    const methods: unknown[] = []
    const registration = { dispose: async () => {} }
    const transform = async () => registration
    const cleanup = await setup(
      {
        location: { directory: root, project: { directory: root } },
        options: {},
        provider: { transform },
        model: { transform },
        websearch: { transform },
        session: { get: async () => ({}), hook: transform },
        tool: { transform, hook: transform },
        integration: {
          transform: async (cb: (editor: unknown) => void) => {
            cb({ method: { update: (m: unknown) => methods.push(m) } })
            return registration
          },
          reload: async () => {},
        },
      } as never,
      ClaudeAuthPlugin,
    )
    await (cleanup as undefined | (() => unknown))?.()
    assert.deepEqual(methods, [])
  })

  it("asks neither the usage nor the profile endpoint", async () => {
    process.env.CLAUDE_AUTH_QUOTA_PROBE = "1"
    try {
      const send = await connect()
      await settle()
      await send()
    } finally {
      delete process.env.CLAUDE_AUTH_QUOTA_PROBE
    }
    assert.deepEqual(
      sent.map((s) => new URL(s.url).pathname),
      ["/v1/messages"],
    )
  })

  const unusable: Array<[string, () => void]> = [
    ["the variable is blank", () => (process.env[VARIABLE] = "  ")],
    ["the file is missing", () => rmSync(tokenFile)],
    ["the file is empty", () => put(tokenFile, "")],
    ["the file holds two words", () => put(tokenFile, "made-up two\n")],
    [
      "the file holds JSON",
      () =>
        put(tokenFile, '{"claudeAiOauth":{"accessToken":"made-up-in-json"}}'),
    ],
  ]
  // Root reads a file whatever its mode says.
  if (process.getuid?.() !== 0) {
    unusable.push([
      "the file is unreadable",
      () => chmodSync(tokenFile, 0o000),
    ])
  }

  for (const [name, spoil] of unusable) {
    it(`fails by name and sends nothing when ${name}`, async () => {
      spoil()
      const send = await connect()
      const error = await failure(send)
      assert.match(error, new RegExp(VARIABLE))
      assert.doesNotMatch(error, /made-up/)
      assert.deepEqual(sent, [])
      assert.deepEqual(spawned, [])
    })
  }

  it("accepts a CRLF line end and refuses a directory", async () => {
    const { readTokenCredentials, tokenFileError } =
      await import("./token-file.ts")
    put(tokenFile, `${token}\r\n`)
    assert.equal(readTokenCredentials().accessToken, token)
    process.env[VARIABLE] = root
    assert.equal(readTokenCredentials().accessToken, "")
    assert.match(tokenFileError(), /does not name a file/)
  })

  it("keeps a token put in the variable itself out of the error", async () => {
    const { tokenFileError } = await import("./token-file.ts")
    process.env[VARIABLE] = token
    assert.ok(!tokenFileError().includes(token))
  })

  it("finds the stored login when the variable is not set", async () => {
    delete process.env[VARIABLE]
    const send = await connect()
    await send()
    assert.equal(sent[0]!.authorization, bearer(OTHER_LOGIN))
  })
})