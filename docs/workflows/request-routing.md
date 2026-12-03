# Request routing

What happens to one request, from the account choice to a spent pool. The overview diagram is in [../architecture.md](../architecture.md); this page orders the gates.

```mermaid
sequenceDiagram
  participant OC as OpenCode
  participant P as Plugin fetch
  participant B as Balancer
  participant A as Anthropic
  OC->>P: POST /v1/messages
  P->>A: request on the active account
  A-->>P: 429
  P->>B: noteRejection(account, headers)
  B-->>P: eject (maybe), maybeRotate
  P->>A: one retry on the new account
  A-->>P: 429 again, pool spent
  P->>B: spentRetryNow
  B-->>OC: retry-after plus the next account back
```

| #   | Step                                                                                                           | Gate                                                   | Cite                                                       |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| 1   | Startup: choose the account with `maybeRotate("startup", { force: true })`                                     | none                                                   | `src/index.ts:625`                                         |
| 2   | Timer: `maybeRotate("sync-tick")` moves a spent account before the next request pays for finding out           | `autoSwitch`                                           | `src/index.ts:776`, `src/balance/rotate.ts:268`            |
| 3   | Rotation is skipped when a named account is pinned                                                             | `pinBlocksRotation`, unless the selection just changed | `src/balance/rotate.ts:278`                                |
| 4   | One account or none: nothing to rotate                                                                         | account count > 1                                      | `src/balance/rotate.ts:284`                                |
| 5   | Choose with `selectAccount` over the assessed accounts                                                         | [selection-tier](../state-machines/selection-tier.md)  | `src/balance/rotate.ts:291`, `src/balance/balancer.ts:743` |
| 6   | A 429 that survived the retries calls `noteRejection`                                                          | `switchOn429`                                          | `src/index.ts:1465`, `src/balance/rotate.ts:466`           |
| 7   | The headers are written to the quota cache; the account is ejected unless they dated and explained the refusal | [ejection](../state-machines/ejection.md)              | `src/balance/rotate.ts:500-514`                            |
| 8   | Rotate again; the request is tried once on the new account                                                     | credentials differ                                     | `src/balance/rotate.ts:515`, `src/index.ts:1466-1470`      |
| 9   | Pool spent: wait with `spentRetryNow`, paced between 60 s and 900 s, never longer than the soonest reset       | no usable account                                      | `src/index.ts:1512`, `src/balance/balancer.ts:937-939,959` |
| 10  | Success clears the ejection and the spent clock, then re-evaluates                                             | status is not 429                                      | `src/index.ts:1543,1735-1736`, `src/balance/rotate.ts:519` |

Recovery time for step 9 is the latest reset among the windows holding the account back, or its ejection end (`src/balance/balancer.ts:908-935`, `src/balance/rotate.ts:528`).
