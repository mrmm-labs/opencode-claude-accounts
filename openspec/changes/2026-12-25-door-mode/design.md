# Design

## Lessons

"Reuses" means the door calls the same function as the plugin. "Own test" is a case in `src/door/*.test.ts`.

| Lesson                                                                         | Evidence                                                             | In the door                                                                     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| A refresh token works once: whoever renews second logs the first one out       | `src/refresh-lock.ts`, `src/refresh-lock.test.ts`                    | Reuses `renewAccount`; new two-process test `src/renew-race.test.ts`            |
| The lock must cover the store, not only the token request                      | found here: `refreshIfNeeded` released before `writeBackCredentials` | Fixed in the shared code; same test                                             |
| A lock taken by check-then-write can be taken twice                            | found here: `acquireRefreshLock`                                     | Fixed in the shared code (link of a finished file); same test                   |
| A dead or unreadable lock must not block forever                               | 662af88 (#53), `src/balance/file-lock.test.ts`                       | Reuses                                                                          |
| Re-read the source before renewing; it may hold a newer login                  | 319e37c (#56), `src/credentials.test.ts`                             | Reuses `renewAccount`                                                           |
| A 401 can come for a token that still looks valid                              | `forceRefreshActiveAccount`, `src/credentials.test.ts`               | Reuses `renewAccount`; own test: one renewal, one retry                         |
| Lending another account's token hides whose quota is spent                     | 0558ccb (#43)                                                        | Not used: the door never lends or calls the CLI; own test on account credit     |
| Renew an expired token before asking for its usage                             | 82b1e15, `src/balance/probe-targets.test.ts`                         | Reuses `probeTargets` and `refreshQuotas`                                       |
| The usage endpoint allows about one call an hour, shared by all processes      | `claimProbe`, `src/balance/quota.test.ts`                            | Reuses                                                                          |
| A session stays on its account, or its prompt cache is lost                    | 27f95c0 (#19), `src/balance/sessions.ts`                             | Own rule (per job, in memory); own test                                         |
| Move only when the account refuses; then not back at once                      | `src/balance/rotate.ts`, `eject`                                     | Reuses `eject`; own test                                                        |
| Every account spent: say until when, do not spin                               | 99c83bd, 64033c7, 1dea269, ADR 0003                                  | Own rule (refuse with a time); own test counts upstream calls                   |
| Short 429 and 529 are retried in place; a long `retry-after` is not waited out | `fetchWithRetry`, `src/index.test.ts`                                | Reuses; own test per code                                                       |
| 5h and weekly windows both bind                                                | `src/balance/balancer.test.ts`                                       | Own check of both; own test at the edge                                         |
| A window past its reset says nothing about now                                 | 319e37c (#56), `hasPassedReset`                                      | Reuses, with the opposite answer: read again, not "0% used"                     |
| No reading means "usable" for the plugin                                       | `assess`                                                             | Opposite: unknown or old is not available; own test                             |
| The operator's ceilings and reserved quota                                     | `src/balance/caps.ts`                                                | Reuses `ceilingFor`: the lower of ceiling and door limit                        |
| "Extra usage enabled" does not mean it can pay                                 | `creditHeadroom`, `src/balance/quota.test.ts`                        | Reuses, behind an explicit opt-in and a daily maximum; own test                 |
| Prices differ by model, version and context size                               | 448df7f (#64), `src/prices.ts`                                       | Reuses `priceOf`                                                                |
| Streams must reach the client as they arrive, and an abort must reach Claude   | `src/v2.ts`, `src/v2.test.ts`                                        | Own test for both                                                               |
| Usage of an aborted stream is incomplete                                       | `src/balance/sse-usage.ts`                                           | Reuses the parser; own rule: the worst case stays booked                        |
| Headers and betas are built in one place                                       | 02624da, `buildRequestHeaders`                                       | Reuses `src/request.ts`; own test on what arrives                               |
| A beta the account cannot use is dropped and the call retried                  | `src/betas.ts`                                                       | Reuses the list; the exclusion is per request, so jobs do not affect each other |
| Volatile system text breaks the prompt cache                                   | 666a872 (#52), 947b0f7 (#31)                                         | Reuses `prepareBody`                                                            |
| Effort rules differ per model                                                  | 7fff60d (#65)                                                        | Reuses `model-config` through `prepareBody`                                     |
| A loopback server is reachable by every local process and by web pages         | 25efe25 (#67), `src/v2-proxy-auth.test.ts`                           | Own pass, Host and Origin checks; own test                                      |
| A busy Keychain read can time out                                              | 1f8c47b (#66)                                                        | Reuses `readAllClaudeAccounts`; a failure is a login fault, not a lost job      |
| Redaction works by key name, at the top level only                             | `AGENTS.md` section 5, `src/logger.test.ts`                          | Flat log fields, no error text from upstream; own scan for the fake login       |
| Shared state files need a lock                                                 | 11a7add, ADR 0004                                                    | Reuses `withFileLock`                                                           |
| Usage is recorded per account and session                                      | `src/balance/usage.ts`                                               | Reuses `recordRequest`, session `door:<job>`                                    |

## Shape

```
job in a VM -> host's per-job address (money caps) -> door address of the job + pass -> account -> Claude
```

`openDoor()` holds the policy, the accounts and the jobs. `door.open({job, models})` starts a listener on 127.0.0.1 and returns `{baseURL, pass, expiresAt}`; `door.close(job)` ends the listener, the pass and every call under way. `main.ts` offers the same two calls on a unix socket in a folder only its owner can open, for hosts in another language.

A pass is 32 random bytes. Only its hash is kept. It works at one address, for one job, for the listed models, until it expires or the job closes.

## Who renews a login

Whoever holds the account's lock file. The holder reads the stored login again, and only renews when that one is still old. The door and the plugin use the same function, lock file and store. A plugin process older than this change still has the old faults, so the guarantee holds once every plugin process runs this version.

The door reads the login of an account when it first needs it, renews within a minute of expiry or after a 401, and stores it where it was read. It never writes OpenCode's `auth.json`, the operator's selection or the login-expired flag.

## Limits

Usable means: enabled, both windows read, the reading young enough, both windows under the limit, no refusal in force, and no per-model weekly cap over the limit.

Paid extra is considered only where the account allows it and only once a window is truly spent. Between the limit and 100% the allowance is the operator's, so the door does not take it. Each paid call books its worst case at list price in `claude-auth/door-extra.json` before it goes out; the real cost replaces it when the whole usage was read. Days are UTC. Amounts are USD at list price, which can differ from the invoice.

## Failures

| Upstream        | Door                                                                           |
| --------------- | ------------------------------------------------------------------------------ |
| 401             | renew once, for all calls it refused, and retry; then set the account aside    |
| 403             | set the account aside, try the next                                            |
| 429             | retry in place while short; then set aside, try the next                       |
| 529, 5xx        | retry 529 in place; then hand the answer on (every account shares the service) |
| no account left | 429, `x-door-wait-until` (unix seconds), `x-door-unsent: 1`                    |
| no login works  | 403, `x-door-login`, `x-door-unsent: 1`                                        |

## Tunnel for a Linux host (not built)

The door stays on the Mac and on loopback. The Mac opens the connection outwards (SSH reverse forward, or WireGuard with the peer pinned) and exposes one unix socket on the host, owned by the host's service user. The host's gate connects to that socket; VMs reach only the gate. No login, lock file or Keychain leaves the Mac, and nothing listens on a LAN or public address. The pass is still required behind the tunnel. When the Mac sleeps the socket is gone; the host treats this as "wait", not as a failed job. Open questions before building: the forward's restart policy, and whether the control calls may cross the tunnel or only model calls.
