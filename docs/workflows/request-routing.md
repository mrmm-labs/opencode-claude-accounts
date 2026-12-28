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
| 1   | Startup: choose the account with `maybeRotate("startup", { force: true })`                                     | none                                                   | `src/index.ts:627`                                         |
| 2   | Timer: `maybeRotate("sync-tick")` moves a spent account before the next request pays for finding out           | `autoSwitch`                                           | `src/index.ts:774`, `src/balance/rotate.ts:347`            |
| 3   | Rotation is skipped when a named account is pinned                                                             | `pinBlocksRotation`, unless the selection just changed | `src/balance/rotate.ts:357`                                |
| 4   | One account or none: nothing to rotate                                                                         | account count > 1                                      | `src/balance/rotate.ts:357`                                |
| 5   | Choose with `selectAccount` over the assessed accounts                                                         | [selection-tier](../state-machines/selection-tier.md)  | `src/balance/rotate.ts:363`, `src/balance/balancer.ts:781` |
| 6   | A 429 that survived the retries calls `noteRejection`                                                          | `switchOn429`                                          | `src/index.ts:1464`, `src/balance/rotate.ts:538`           |
| 7   | The headers are written to the quota cache; the account is ejected unless they dated and explained the refusal | [ejection](../state-machines/ejection.md)              | `src/balance/rotate.ts:572-586`                            |
| 8   | Rotate again; the request is tried once on the new account                                                     | credentials differ                                     | `src/balance/rotate.ts:587`, `src/index.ts:1465-1469`      |
| 9   | Pool spent: wait with `spentRetryNow`, paced between 60 s and 900 s, never longer than the soonest reset       | no usable account                                      | `src/index.ts:1511`, `src/balance/balancer.ts:975-977,959` |
| 10  | Success clears the ejection and the spent clock, then re-evaluates                                             | status is not 429                                      | `src/index.ts:1542,1735-1736`, `src/balance/rotate.ts:591` |

Recovery time for step 9 is the latest reset among the windows holding the account back, or its ejection end (`src/balance/balancer.ts:946-973`, `src/balance/rotate.ts:600`).
