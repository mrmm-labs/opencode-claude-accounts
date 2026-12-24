/**
 * A Keychain read that timed out, usually because the machine is busy, is the
 * one failure worth retrying. A denied or locked Keychain is not: asking again
 * only raises the dialog again.
 */

import { acquireRefreshLock } from "./refresh-lock.ts"

export class KeychainTimeoutError extends Error {
  constructor(source: string, options?: ErrorOptions) {
    super(`Keychain read timed out: ${source}`, options)
    this.name = "KeychainTimeoutError"
  }
}

/** Entries the latest account scan could not read in time. */
export const timedOutSources = new Set<string>()

const RETRY_DELAYS_MS = [500, 1500, 4000]
const SCAN_LOCK_WAIT_MS = 10_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** One process scans at a time; after a while, scan anyway. */
async function scanLock(dir?: string): Promise<(() => void) | null> {
  const deadline = Date.now() + SCAN_LOCK_WAIT_MS
  let release = acquireRefreshLock("keychain-scan", { dir })
  while (!release && Date.now() < deadline) {
    await sleep(100 + Math.random() * 200)
    release = acquireRefreshLock("keychain-scan", { dir })
  }
  return release
}

/**
 * Run `read`, again with backoff while it times out, wholly or in part. The
 * jitter keeps processes started together from retrying together.
 */
export async function loadWithRetry<T>(
  read: () => T,
  { delays = RETRY_DELAYS_MS, dir }: { delays?: number[]; dir?: string } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= delays.length
    const release = await scanLock(dir)
    try {
      const value = read()
      if (last || timedOutSources.size === 0) return value
    } catch (err) {
      if (last || !(err instanceof KeychainTimeoutError)) throw err
    } finally {
      release?.()
    }
    await sleep(delays[attempt]! * (0.5 + Math.random()))
  }
}
