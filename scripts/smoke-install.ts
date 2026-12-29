/**
 * Installs the plugin the way installation.md says, in an empty home folder,
 * and asks OpenCode 1 and 2 whether they loaded it.
 *
 *   node --experimental-strip-types scripts/smoke-install.ts            the published release
 *   node --experimental-strip-types scripts/smoke-install.ts <archive>  a packed archive
 *
 * Linux only: on macOS the plugin would read the real Keychain.
 */
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const V1 = "opencode-ai@1.18.31"
const V2 = "@opencode/cli@2.6.6"
const PASSWORD = "smoke"

assert.equal(process.platform, "linux", "runs on Linux only")

const work = mkdtempSync(join(tmpdir(), "smoke-install-"))
const guide = readFileSync(
  new URL("../installation.md", import.meta.url),
  "utf8",
)
const blocks = [...guide.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!)

function block(start: string): string {
  const found = blocks.find((b) => b.startsWith(start))
  assert.ok(found, `installation.md has no command block starting ${start}`)
  return found
}

function swap(text: string, from: RegExp | string, to: string): string {
  assert.ok(
    text.search(from) >= 0,
    `installation.md no longer contains ${from}`,
  )
  return text.replace(from, () => to)
}

let download = block("VERSION=")
const configure = block("node -e")

const archive = process.argv[2]
if (archive) {
  const name = basename(archive)
  const version = /^opencode-claude-accounts-(.+)\.tgz$/.exec(name)?.[1]
  assert.ok(version, `unexpected archive name ${name}`)
  const served = join(work, "release")
  mkdirSync(served)
  copyFileSync(resolve(archive), join(served, name))
  const sum = createHash("sha256").update(readFileSync(archive)).digest("hex")
  writeFileSync(join(served, `${name}.sha256`), `${sum}  ${name}\n`)
  download = swap(download, /^VERSION=.*$/m, `VERSION=${version}`)
  download = swap(download, /^URL=.*$/m, `URL="file://${served}"`)
}

function homeEnv(home: string): NodeJS.ProcessEnv {
  mkdirSync(home, { recursive: true })
  return {
    PATH: process.env.PATH,
    HOME: home,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  }
}

const installed = (home: string) =>
  join(
    home,
    ".local/share/opencode-plugins/node_modules/opencode-claude-accounts",
  )

function refusesDamagedArchive(): void {
  const home = join(work, "damaged")
  const damaged = swap(
    download,
    "shasum -a 256",
    'printf x >> "$NAME" &&\n  shasum -a 256',
  )
  const run = spawnSync("bash", ["-c", damaged], { env: homeEnv(home) })
  assert.notEqual(run.status, 0, "a damaged archive was accepted")
  assert.equal(existsSync(installed(home)), false)
}

async function loads(
  key: "plugin" | "plugins",
  cli: string,
  port: number,
  path: string,
  loaded: (body: string) => boolean,
): Promise<void> {
  const home = join(work, key)
  const env = homeEnv(home)
  const bash = (script: string) =>
    execFileSync("bash", ["-c", script], { env, cwd: home, stdio: "inherit" })

  bash(download)
  const config = join(home, ".config/opencode/opencode.json")
  mkdirSync(join(home, ".config/opencode"), { recursive: true })
  writeFileSync(
    config,
    JSON.stringify({ [key]: ["opencode-claude-accounts@latest"] }),
  )
  bash(
    key === "plugins"
      ? configure
      : swap(configure, "key = 'plugins'", "key = 'plugin'"),
  )
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), {
    [key]: [installed(home)],
  })

  mkdirSync(join(home, ".claude"))
  writeFileSync(
    join(home, ".claude/.credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "made-up",
        refreshToken: "made-up",
        expiresAt: 4_102_444_800_000,
        subscriptionType: "max",
      },
    }),
  )

  const tool = join(work, `cli-${key}`)
  execFileSync("npm", ["install", "--prefix", tool, "--no-audit", cli], {
    stdio: "inherit",
  })
  const server = spawn(
    join(tool, "node_modules/.bin/opencode"),
    [
      "serve",
      "--print-logs",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      env: { ...env, OPENCODE_PASSWORD: PASSWORD },
      cwd: home,
      stdio: "inherit",
    },
  )
  const authorization = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`
  let last = "no answer"
  try {
    const end = Date.now() + 90_000
    while (Date.now() < end) {
      await sleep(1000)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: { authorization },
          signal: AbortSignal.timeout(90_000),
        })
        last = await res.text()
        if (res.ok && loaded(last)) {
          console.log(`ok: ${cli} loaded the plugin`)
          return
        }
      } catch (error) {
        last = String(error)
      }
    }
  } finally {
    server.kill()
  }
  assert.fail(`${cli} did not load the plugin: ${last.slice(0, 2000)}`)
}

try {
  refusesDamagedArchive()
  await loads("plugins", V2, 47911, "/api/plugin", (body) =>
    JSON.parse(body).data.some(
      (p: { id: string; state: { status: string } }) =>
        p.id === "claude-accounts" && p.state.status === "active",
    ),
  )
  await loads("plugin", V1, 47912, "/provider/auth", (body) =>
    body.includes("Switch Claude Code account"),
  )
} finally {
  rmSync(work, { recursive: true, force: true })
}
