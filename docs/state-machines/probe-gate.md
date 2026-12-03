# Probe gate

Whether the plugin may ask Anthropic for an account's usage now. Two layers keep several processes from hammering the endpoint.

```mermaid
stateDiagram-v2
  [*] --> due
  due --> claimed: claimProbe wins the file lock
  claimed --> due: claim expires after maxAge
  claimed --> blocked: usage endpoint answers 429
  blocked --> due: retry-after passes
```

| State     | Meaning                                                                                                 | Cite                                                       |
| --------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `due`     | cache entry missing or stale, not blocked, no live claim                                                | `src/balance/quota.ts:702-717`                             |
| `claimed` | another process (or this one) holds a claim until `now + maxAge` (10 min default) in the `.claims` file | `src/balance/quota.ts:502-528`, `src/balance/quota.ts:685` |
| `blocked` | in-memory `probeBlockedUntil` after a 429 on the usage endpoint                                         | `src/balance/quota.ts:463-479`                             |

| Transition   | Guard                                                                        | Cite                           |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------ |
| skip         | a held reading already has `extra` (credits data)                            | `src/balance/quota.ts:702-705` |
| skip         | `probeBlocked`                                                               | `src/balance/quota.ts:706-709` |
| skip         | `claimProbe` returns false                                                   | `src/balance/quota.ts:710-713` |
| to `blocked` | HTTP 429: block and extend the claim to `now + retry-after` (default 3600 s) | `src/balance/quota.ts:722-732` |
| to `due`     | `until <= now`, entry deleted on read                                        | `src/balance/quota.ts:471-477` |

Result counters `probed`, `skipped`, `failed`, `limited` are in `ProbeResult` (`src/balance/quota.ts:485-490`).
