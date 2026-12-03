# Selection tier

Which rung `selectAccount()` served from (`src/balance/balancer.ts:743`). The returned `Decision.pool` names it. The ladder is tried top to bottom; a lower rung is used only when every rung above has no candidate.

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
| a pool name            | the first pool, in order, with at least one healthy account; the pool's strategy (or the global one) picks | `src/balance/balancer.ts:758-783` |
| `over-threshold`       | all spent, but some account is not refused, not ejected, not reserved, and under 100%                      | `src/balance/balancer.ts:799-819` |
| `reserved`             | `capMode` is `soft`, or the session allows reserve; the account least past its ceiling                     | `src/balance/balancer.ts:824-846` |
| `credits`              | `useCredits` is not false and the account has `paidCapacity`; the emptiest                                 | `src/balance/balancer.ts:856-876` |
| `exhausted`            | nothing else; the account that resets first                                                                | `src/balance/balancer.ts:879-893` |

Strategies (the `BalanceStrategy` union at `src/config.ts:234`, table at `src/balance/balancer.ts:697`): `sticky` (default, keeps prompt cache warm), `priority`, `least-loaded`, `round-robin`, `weighted`, `least-used`, `random`, `p2c`, `expiring`. Cap modes (`src/config.ts:166`): `soft`, `hard`.

No pools resolve to no decision at all (`src/balance/balancer.ts:745-746`).
