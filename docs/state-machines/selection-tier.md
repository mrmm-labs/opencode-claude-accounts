# Selection tier

Which rung `selectAccount()` served from (`src/balance/balancer.ts:781`). The returned `Decision.pool` names it. The ladder is tried top to bottom; a lower rung is used only when every rung above has no candidate.

```mermaid
stateDiagram-v2
  [*] --> configured_pool
  configured_pool --> over_threshold: no healthy account in any pool
  over_threshold --> reserved: none serving past switchAt
  reserved --> credits: none reservable
  credits --> exhausted: none with credit headroom
  exhausted --> [*]
```

| Tier (`Decision.pool`) | Chosen when                                                                                                | Cite                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------- |
| a pool name            | the first pool, in order, with at least one healthy account; the pool's strategy (or the global one) picks | `src/balance/balancer.ts:796-821` |
| `over-threshold`       | all spent, but some account is not refused, not ejected, not reserved, and under 100%                      | `src/balance/balancer.ts:837-857` |
| `reserved`             | `capMode` is `soft`, or the session allows reserve; the account least past its ceiling                     | `src/balance/balancer.ts:862-884` |
| `credits`              | `useCredits` is not false and the account has `paidCapacity`; the emptiest                                 | `src/balance/balancer.ts:894-914` |
| `exhausted`            | nothing else; the account that resets first                                                                | `src/balance/balancer.ts:917-931` |

Pools come from `resolvePools()`: `pinned` first (a pin with `pinBlocksRotation` off), then the configured pools, then `unplaced` (usable accounts no preset names, never one lent through `door`). With `pinBlocksRotation` on, the ladder is not consulted: the pinned account serves.

Strategies (the `BalanceStrategy` union at `src/config.ts:245`, table at `src/balance/balancer.ts:735`): `sticky` (default, keeps prompt cache warm), `priority`, `least-loaded`, `round-robin`, `weighted`, `least-used`, `random`, `p2c`, `expiring`. Cap modes (`src/config.ts:168`): `soft`, `hard`.

No pools resolve to no decision at all (`src/balance/balancer.ts:783-784`).
