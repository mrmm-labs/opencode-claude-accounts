# Ejection (cooling)

A per-account hold after a refusal the quota headers cannot explain. In memory and per process on purpose: persisting it would let one process's 429 move another process's account (`src/balance/balancer.ts:92-103`). The map entry is `{ until, count }`.

```mermaid
stateDiagram-v2
  [*] --> serving
  serving --> ejected: eject, count 1
  ejected --> ejected: eject again, count n+1
  ejected --> serving: until passes, entry dropped
  ejected --> serving: request succeeds
```

| State     | Meaning                                                                       | Cite                              |
| --------- | ----------------------------------------------------------------------------- | --------------------------------- |
| `serving` | no map entry                                                                  | `src/balance/balancer.ts:133-138` |
| `ejected` | entry with `until` in the future; `count` is the run of consecutive ejections | `src/balance/balancer.ts:92,103`  |

| Transition      | Guard and effect                                                                                      | Cite                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `eject`         | `until = now + max(min(ejectFor x count, 1 hour), retry-after)`; `ejectFor` 0 means retry-after only  | `src/balance/balancer.ts:105-125`                                  |
| expiry          | read after `until`: entry deleted, so the backoff count survives only while the account keeps failing | `src/balance/balancer.ts:139-143`                                  |
| `clearEjection` | called by `noteSuccess` when an account serves a request                                              | `src/balance/balancer.ts:128-131`, `src/balance/rotate.ts:519-521` |
| caller          | `noteRejection` ejects only when the 429 headers carried no reset time or reported room               | `src/balance/rotate.ts:461,500-514`                                |

Reader: `assess()` turns an ejected account into standing `ejected` ([account-standing.md](account-standing.md)); `recoveryTimes()` uses `until` as the earliest return (`src/balance/balancer.ts:908-925`).
