# Quota refresh

How the per-account quota cache gets its readings. The balancer reads only the cache.

```mermaid
flowchart LR
  H[response headers] --> W[writeQuotaForAccount]
  U[usage endpoint probe] --> W
  W --> C[(quota cache file)]
  C --> S[assess and selectAccount]
```

| #   | Step                                                                                              | Gate                                          | Cite                                                                         |
| --- | ------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | Every response and every 429 writes the rate-limit headers into the cache                         | headers parse                                 | `src/balance/rotate.ts:475`, `src/index.ts:1584`, `src/balance/quota.ts:285` |
| 2   | A tick builds probe targets from accounts whose token is valid or renewable                       | credentials                                   | `src/balance/quota.ts:433-459`                                               |
| 3   | `refreshQuotas` fetches the usage endpoint per account                                            | [probe-gate](../state-machines/probe-gate.md) | `src/index.ts:695`, `src/balance/quota.ts:672`                               |
| 4   | A parsed body is written; an unparsed one counts as failed                                        | `parseUsageBody`                              | `src/balance/quota.ts:735-742`                                               |
| 5   | A reading older than `quotaMaxAge` is ignored by `assess`, so a stale account reads as `unprobed` | `quotaMaxAge`                                 | `src/balance/balancer.ts:189,236`                                            |
