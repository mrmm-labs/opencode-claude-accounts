# State machines

One page per entity whose state the plugin tracks. None is a stored column: each is computed from credentials, the quota cache, the config and the clock, or held in process memory. Each page has a Mermaid `stateDiagram-v2`, a states table, a transitions table with guards, and `file:line` cites. Derived from the code, never invented.

**Before changing code:** `graphify explain "<symbol>"` first (`pnpm run graph` refreshes the graph). Change a state, transition, guard or flow here → update its page in the same PR; `scripts/state-machine-docs.test.ts` fails when a page and the code disagree.

| Entity             | Page                                       | Where it lives                                       |
| ------------------ | ------------------------------------------ | ---------------------------------------------------- |
| Credential state   | [credential-state.md](credential-state.md) | `src/balance/rotate.ts`, computed per call           |
| Account standing   | [account-standing.md](account-standing.md) | `src/balance/balancer.ts`, computed per call         |
| Ejection (cooling) | [ejection.md](ejection.md)                 | `src/balance/balancer.ts`, in memory, per process    |
| Selection tier     | [selection-tier.md](selection-tier.md)     | `src/balance/balancer.ts`, computed per call         |
| Probe gate         | [probe-gate.md](probe-gate.md)             | `src/balance/quota.ts`, in memory plus a claims file |

Flows that move these: [../workflows/](../workflows/README.md).
