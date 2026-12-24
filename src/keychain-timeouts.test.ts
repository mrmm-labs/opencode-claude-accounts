import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  KeychainTimeoutError,
  loadWithRetry,
  timedOutSources,
} from "./keychain-timeouts.ts"
import { acquireRefreshLock, lockPathFor } from "./refresh-lock.ts"
import { writeFile } from "node:fs/promises"

const options = async () => ({
  delays: [1, 1],
  dir: await mkdtemp(join(tmpdir(), "keychain-scan-")),
})

describe("loadWithRetry", () => {
  it("retries a timed out read until it succeeds", async () => {
    let calls = 0
    const value = await loadWithRetry(
      () => {
        if (++calls < 3) throw new KeychainTimeoutError("svc")
        return "ok"
      },
      await options(),
    )
    assert.equal(value, "ok")
    assert.equal(calls, 3)
  })

  it("gives up after the last delay", async () => {
    let calls = 0
    await assert.rejects(
      loadWithRetry(
        () => {
          calls++
          throw new KeychainTimeoutError("svc")
        },
        await options(),
      ),
      KeychainTimeoutError,
    )
    assert.equal(calls, 3)
  })

  it("does not retry other failures", async () => {
    let calls = 0
    await assert.rejects(
      loadWithRetry(
        () => {
          calls++
          throw new Error("Keychain access was denied.")
        },
        await options(),
      ),
      /denied/,
    )
    assert.equal(calls, 1)
  })

  it("retries a partial read and keeps what the last one returned", async () => {
    let calls = 0
    const value = await loadWithRetry(
      () => {
        timedOutSources.clear()
        if (++calls === 1) timedOutSources.add("slow")
        return calls
      },
      await options(),
    )
    assert.equal(value, 2)
  })

  it("waits for another process that is reading the Keychain", async () => {
    const opts = await options()
    const path = lockPathFor("keychain-scan", opts.dir)
    // A live process other than this one: the test runner's parent.
    await writeFile(path, JSON.stringify({ pid: process.ppid, at: Date.now() }))
    const started = Date.now()
    setTimeout(() => void writeFile(path, ""), 300)
    await loadWithRetry(() => "ok", opts)
    assert.ok(Date.now() - started >= 250)
    assert.ok(acquireRefreshLock("keychain-scan", { dir: opts.dir }))
  })
})
