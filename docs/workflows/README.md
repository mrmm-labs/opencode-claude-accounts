# Workflows

One page per domain: ordered steps, the gate at each, and the state machine it moves. Derived from code; every step cites its source.

**Before changing code:** `graphify explain "<symbol>"` first (`pnpm run graph` refreshes the graph). Change a state, transition, guard or flow here → update its page in the same PR; `scripts/state-machine-docs.test.ts` fails when a page and the code disagree.

| Domain                                            | Page                                     | Machines it moves                                                                                                                                           |
| ------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request routing: a 429 to a new account or a wait | [request-routing.md](request-routing.md) | [ejection](../state-machines/ejection.md), [account-standing](../state-machines/account-standing.md), [selection-tier](../state-machines/selection-tier.md) |
| Quota refresh: how readings reach the cache       | [quota-refresh.md](quota-refresh.md)     | [probe-gate](../state-machines/probe-gate.md), [account-standing](../state-machines/account-standing.md)                                                    |
| Forecast: will the pool last                      | [forecast.md](forecast.md)               | none (reads standing and the cache)                                                                                                                         |
