# Credential state

Whether an account can authenticate right now. Computed by `credentialState()` on each rotation and recovery check (`src/balance/rotate.ts:198-207`); the type is `CredentialState` (`src/balance/balancer.ts:49`). Headroom is ignored for an `unusable` account (`src/balance/balancer.ts:217`).

```mermaid
stateDiagram-v2
  [*] --> ok
  [*] --> refreshable
  [*] --> unusable
  refreshable --> ok: token renewed
  ok --> refreshable: expiresAt passes, refresh token held
  ok --> unusable: expiresAt passes, no refresh token
  refreshable --> unusable: refresh token lost
```

| State         | Meaning                                                                                           | Cite                                                         |
| ------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `ok`          | token not expired, or no expiry (a long-lived token)                                              | `src/balance/rotate.ts:204-205`                              |
| `refreshable` | expired but a refresh token exists: still a candidate, ranked behind accounts needing no recovery | `src/balance/rotate.ts:206`, `src/balance/balancer.ts:42-49` |
| `unusable`    | no access token, or expired with no refresh token: never selected, never counted in recovery      | `src/balance/rotate.ts:203`, `src/balance/balancer.ts:917`   |

| Transition       | Guard                                              | Cite                            |
| ---------------- | -------------------------------------------------- | ------------------------------- |
| to `ok`          | `expiresAt` undefined or in the future             | `src/balance/rotate.ts:204-205` |
| to `refreshable` | expired and `refreshToken` set                     | `src/balance/rotate.ts:206`     |
| to `unusable`    | no `accessToken`, or expired and no `refreshToken` | `src/balance/rotate.ts:203,206` |

Renewal is done on the request path, in the door (`src/door/door.ts`) and in the probe (`src/balance/quota.ts:425-433`, `renew`). All of them go through `renewAccount()`, which holds the per-account lock over read, renew and store. This page only tracks what `credentialState()` reports.
