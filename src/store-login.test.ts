import assert from "node:assert/strict"
import fs, { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { renewAccount } from "./credentials.ts"
import { writeBackCredentials } from "./keychain.ts"

describe("storing a renewed login when the disk refuses", () => {
  const rename = fs.renameSync
  const setup = async (failures: number) => {
    const dir = await mkdtemp(join(tmpdir(), "store-login-"))
    const file = join(dir, ".credentials.json")
    writeFileSync(
      file,
      JSON.stringify({
        claudeAiOauth: { accessToken: "a0", refreshToken: "r0", expiresAt: 1 },
      }),
    )
    let left = failures
    fs.renameSync = (from, to) => {
      if (String(to).endsWith(".credentials.json") && left-- > 0) {
        throw new Error("EIO")
      }
      rename(from, to)
    }
    syncBuiltinESMExports()
    return { dir, file }
  }
  afterEach(() => {
    fs.renameSync = rename
    syncBuiltinESMExports()
  })
  const renewed = {
    accessToken: "a1",
    refreshToken: "r1",
    expiresAt: Date.now() + 3_600_000,
  }

  it("leaves no copy of the login behind", async () => {
    const { dir } = await setup(1)
    assert.equal(writeBackCredentials("file", renewed, dir), false)
    assert.deepEqual(readdirSync(dir), [".credentials.json"])
  })

  it("tries again, as the stored refresh token is used up", async () => {
    const { dir, file } = await setup(2)
    const account = {
      label: "x",
      source: "file",
      configDir: dir,
      credentials: { accessToken: "a0", refreshToken: "r0", expiresAt: 1 },
    }
    assert.equal(
      renewAccount(account, 60_000, () => renewed),
      renewed,
    )
    assert.equal(
      JSON.parse(readFileSync(file, "utf8")).claudeAiOauth.refreshToken,
      "r1",
    )
  })
})
