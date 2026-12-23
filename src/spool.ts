/**
 * A bounded on-disk queue for spans the collector did not take: one OTLP body per line,
 * oldest dropped first when the file would pass its cap. The exporter replays it in order
 * once the collector answers. Synchronous because it only runs on a failed post or a replay.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

export const SPOOL_CAP_BYTES = 64 * 1024 * 1024

export class Spool {
  /** Lines dropped since this process started because the file was full. */
  dropped = 0

  readonly path: string
  private cap: number

  constructor(path: string, cap = SPOOL_CAP_BYTES) {
    this.path = path
    this.cap = cap
  }

  size(): number {
    try {
      return statSync(this.path).size
    } catch {
      return 0
    }
  }

  read(): string[] {
    try {
      return readFileSync(this.path, "utf8").split("\n").filter(Boolean)
    } catch {
      return []
    }
  }

  append(line: string): void {
    const add = Buffer.byteLength(line) + 1
    if (add > this.cap) {
      this.dropped++
      return
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      if (this.size() + add > this.cap) {
        const keep = this.read()
        let total = add
        let from = keep.length
        while (
          from > 0 &&
          total + Buffer.byteLength(keep[from - 1]!) + 1 <= this.cap
        )
          total += Buffer.byteLength(keep[--from]!) + 1
        this.dropped += from
        writeFileSync(
          this.path,
          keep
            .slice(from)
            .map((l) => l + "\n")
            .join(""),
        )
      }
      appendFileSync(this.path, line + "\n")
    } catch {
      this.dropped++
    }
  }

  /** Removes the first n lines, the ones a replay has delivered. */
  consume(n: number): void {
    const rest = this.read().slice(n)
    try {
      writeFileSync(this.path, rest.map((l) => l + "\n").join(""))
    } catch {
      // An unwritable spool is as good as a full one: the lines stay and replay again.
    }
  }

  clear(): void {
    this.consume(Infinity)
  }
}
