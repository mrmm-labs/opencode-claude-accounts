/**
 * A token mounted as a file, for a host with no Keychain and no `claude` login
 * of its own. It is the only module that knows the variable and reads the file,
 * and it can neither write nor start anything, so the token stays where the
 * operator put it. Errors name the variable and a reason, never the path or the
 * content: either could be the token.
 */
import { readFileSync, statSync } from "node:fs"
import type { ClaudeCredentials } from "./keychain.ts"

const VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN_FILE"

export const TOKEN_SOURCE = "token-file"

/** The token carries no expiry date. */
const NO_EXPIRY = Date.UTC(9999, 0)

/** Set but blank still counts: a typing mistake must not reach another login. */
export function tokenFileConfigured(): boolean {
  return process.env[VARIABLE] !== undefined
}

function read(): { token: string } | { reason: string } {
  const path = process.env[VARIABLE] ?? ""
  if (!path.trim()) return { reason: "the variable is blank" }
  let raw: string
  try {
    // A pipe would block the read for ever.
    if (!statSync(path).isFile()) return { reason: "it does not name a file" }
    raw = readFileSync(path, "utf-8")
  } catch (err) {
    const missing = (err as { code?: string }).code === "ENOENT"
    return {
      reason: missing ? "the file is missing" : "the file is unreadable",
    }
  }
  const token = raw.replace(/[\r\n]+$/, "")
  if (!token) return { reason: "the file is empty" }
  // The characters a bearer token may hold, which no JSON document fits.
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
    return { reason: "the file does not hold exactly one token" }
  }
  return { token }
}

/** With an unusable file the access token is empty, never the last one read. */
export function readTokenCredentials(): ClaudeCredentials {
  const result = read()
  return {
    accessToken: "token" in result ? result.token : "",
    refreshToken: "",
    expiresAt: NO_EXPIRY,
  }
}

/** Why the token did not work: the file is unusable, or Anthropic refused it. */
export function tokenFileError(): string {
  const result = read()
  const reason =
    "reason" in result
      ? result.reason
      : "Anthropic refused the token. It is expired or revoked and must be replaced"
  return `${VARIABLE}: ${reason}`
}
