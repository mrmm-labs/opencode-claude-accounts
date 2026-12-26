/**
 * The door as a process, for a host written in another language.
 *
 *   node dist/door/main.js <control socket> [upstream]
 *
 * It prints `ready` once the socket listens. The socket lives in a folder only
 * its owner can open, which is what guards the control calls:
 *
 *   POST   /jobs        {"job", "models", "ttlSeconds"?} -> {"baseURL", "pass", "expiresAt"}
 *   DELETE /jobs/<job>  -> 204
 */
import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  CONFIG_FILENAME,
  CONFIG_FILENAME_JSON,
  primeConfig,
  stripJsonc,
} from "../config.ts"
import { initLogger } from "../logger.ts"
import { openDoor, type Door, type JobRequest } from "./door.ts"

/** Where a login may be sent: over TLS, or to this machine. */
export function upstreamOf(arg: string): string {
  const url = new URL(arg)
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1"
  if (url.protocol !== "https:" && !local) {
    throw new Error("door: the upstream must be https")
  }
  return url.origin
}

export function control(door: Door): Server {
  return createServer((req, res) => {
    const answer = (status: number, body?: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const run = async (): Promise<void> => {
      const path = req.url ?? ""
      if (req.method === "POST" && path === "/jobs") {
        let text = ""
        for await (const c of req) {
          text += String(c)
          if (text.length > 65_536) throw new Error("door: too large")
        }
        answer(200, await door.open(JSON.parse(text) as JobRequest))
      } else if (req.method === "DELETE" && path.startsWith("/jobs/")) {
        await door.close(decodeURIComponent(path.slice("/jobs/".length)))
        answer(204)
      } else {
        answer(404)
      }
    }
    run().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : ""
      // Only the door's own words; a parser error may quote its input.
      answer(400, {
        error: message.startsWith("door") ? message : "door: a bad request",
      })
    })
  })
}

/**
 * Node gives up on a silent answer after 300 s, which a long thinking call can
 * reach. The door has its own idle limit, so the runtime's is lifted.
 */
function patientFetch(): typeof fetch {
  if ("bun" in process.versions) return fetch
  // Loads Node's fetch, which registers its agent.
  void Headers
  const agent = (globalThis as Record<symbol, unknown>)[
    Symbol.for("undici.globalDispatcher.1")
  ] as { constructor: new (o: object) => unknown } | undefined
  if (!agent) throw new Error("door: the runtime's fetch agent is not found")
  const dispatcher = new agent.constructor({
    headersTimeout: 0,
    bodyTimeout: 0,
  })
  return ((input: string | URL, init?: RequestInit) =>
    fetch(input, { ...init, dispatcher } as RequestInit)) as typeof fetch
}

/**
 * The plugin skips a settings file it cannot read, which suits a session. Here
 * a slip would bring back the other `door` section, with its accounts, and
 * renewing. So settings beside the socket count whole, or the door stays shut.
 */
function requireSettings(dir: string, door: unknown): void {
  for (const name of [CONFIG_FILENAME, CONFIG_FILENAME_JSON]) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    let own: Record<string, unknown> | null
    try {
      own = JSON.parse(stripJsonc(readFileSync(file, "utf8")))
    } catch {
      throw new Error(`door: ${name} beside the socket cannot be read`)
    }
    if (!own?.door || typeof own.door !== "object") {
      throw new Error(`door: ${name} beside the socket has no door section`)
    }
    if ("runMinutes" in own) {
      throw new Error(`door: runMinutes in ${name} belongs in its door section`)
    }
    if (JSON.stringify(own.door) !== JSON.stringify(door)) {
      throw new Error(`door: other settings override ${name} beside the socket`)
    }
  }
}
async function main(sock: string, upstream?: string): Promise<void> {
  // patientFetch builds on the fetch agent inside Node, which 24 changed.
  const { node } = process.versions
  if (!("bun" in process.versions) && node.split(".")[0] !== "22") {
    throw new Error(`door: needs Node 22, this is Node ${node}`)
  }
  if (statSync(dirname(sock)).mode & 0o077) {
    throw new Error("door: the socket's folder must be open to its owner only")
  }
  // Settings beside the socket win over those in OpenCode's folder.
  const config = primeConfig(dirname(sock))
  requireSettings(dirname(sock), config.door)
  initLogger({ config })
  const door = openDoor({
    fetchImpl: patientFetch(),
    ...(upstream ? { upstream: upstreamOf(upstream) } : {}),
  })
  if (existsSync(sock)) rmSync(sock)
  const server = control(door)
  const stop = (): void => {
    server.close()
    void door.closeAll().finally(() => process.exit(0))
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  // A host that died cannot close its jobs.
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) stop()
  }, 5000).unref()
  server.listen(sock, () => console.log("ready"))
}

const [entry, sock, upstream] = process.argv.slice(1)
if (entry && sock && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  main(sock, upstream).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : "door: did not start")
    process.exit(1)
  })
}
