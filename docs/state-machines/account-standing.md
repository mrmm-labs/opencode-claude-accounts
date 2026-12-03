# Account standing

The health `assess()` returns for each account (`src/balance/balancer.ts:179`). Computed, never stored: a different clock, cache or config gives a different answer. Branches are checked in this order and the first match wins.

```mermaid
stateDiagram-v2
  [*] --> unusable
  [*] --> ejected
  [*] --> unprobed
  [*] --> rejected
  [*] --> spent
  [*] --> reserved
  [*] --> healthy
  unusable --> healthy: credentials restored
  ejected --> healthy: ejection expires or a request succeeds
  unprobed --> healthy: a quota reading arrives
  healthy --> spent: utilisation reaches switchAt
  healthy --> reserved: utilisation reaches a maxUsage ceiling
  healthy --> rejected: server refuses a window
  reserved --> spent: utilisation reaches switchAt
  spent --> healthy: window resets
  rejected --> healthy: window resets
  reserved --> healthy: ceiling raised or window resets
  healthy --> ejected: a refusal the headers do not explain
```

| State      | `healthy` | Reason string                                          | Cite                              |
| ---------- | --------- | ------------------------------------------------------ | --------------------------------- |
| `unusable` | false     | credentials expired and cannot be refreshed            | `src/balance/balancer.ts:217-224` |
| `ejected`  | false     | ejected for Ns                                         | `src/balance/balancer.ts:226-234` |
| `unprobed` | true      | none; no quota reading is not a fault                  | `src/balance/balancer.ts:242-247` |
| `rejected` | false     | server rejected (window refused and reset still ahead) | `src/balance/balancer.ts:254-264` |
| `spent`    | false     | at N% of the switch window                             | `src/balance/balancer.ts:265-281` |
| `reserved` | false     | reserved: at N% (ceiling M%)                           | `src/balance/balancer.ts:285-297` |
| `healthy`  | true      | none                                                   | `src/balance/balancer.ts:299-314` |

Flags: `paidCapacity` is set on `rejected` and on `spent` at 100% when credits have headroom (`src/balance/balancer.ts:262,276`); `reserved` and `reservedMargin` ride on a `spent` account that is also past a ceiling (`src/balance/balancer.ts:277-279`).

| Transition            | Guard                                                                            | Cite                          |
| --------------------- | -------------------------------------------------------------------------------- | ----------------------------- |
| healthy to `spent`    | `utilization >= switchAt` on the configured window                               | `src/balance/balancer.ts:265` |
| healthy to `reserved` | under `switchAt` but past a `maxUsage` ceiling on either the 5h or weekly window | `src/balance/balancer.ts:285` |
| healthy to `rejected` | window `status === "rejected"` and reset in the future                           | `src/balance/balancer.ts:254` |
| any to `ejected`      | an entry in the ejection map ([ejection.md](ejection.md))                        | `src/balance/balancer.ts:226` |
| any to `unusable`     | [credential-state.md](credential-state.md) says `unusable`                       | `src/balance/balancer.ts:217` |
