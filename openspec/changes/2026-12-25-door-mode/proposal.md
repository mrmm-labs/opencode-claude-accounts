## Why

An automation host on the operator's Mac runs coding jobs in small VMs. Those jobs need Claude, and must never see a login. The host's own login helper imports internals of this package (`request-body`, `betas`, `transforms`, `model-config`), cannot renew a login, cannot change account and knows nothing of quota. A second implementation of any of these would repeat faults this package already paid for (see the lessons table in `design.md`).

Writing the table also found faults in the shared refresh code that matter more once two processes renew logins: the lock is let go before the renewed login is stored, two processes can both take it, a renewal forced by a 401 takes no lock, and a renewed login is passed to `security` as a process argument.

## What Changes

- **Door mode.** A new package entry, `./door`, and a runnable `dist/door/main.js`. Per job it opens an address on 127.0.0.1 and a temporary pass, chooses the account, renews its login, keeps to its limits and sends the request the way the plugin does.
- **Per-account policy.** A new `door` section in `claude-auth.jsonc`: enabled, 5h limit, weekly limit, paid extra, its daily maximum. Nothing is enabled by default; limits default to 85%; paid extra is off.
- **Wait answer.** When no account may be used, a 429 with `x-door-wait-until`, so the host pauses the job.
- **One renewal at a time.** `renewAccount` holds the per-account lock over read, renew and store, on every path, for the plugin and the door.
- **The login stays out of process arguments.** The Keychain write goes through the standard input of `security -i`. The plugin still falls back to the old form when a login is too long for it; the door never does.
- `buildRequestHeaders`, `fetchWithRetry` and the URL rewrite move from `index.ts` to `request.ts`, unchanged, so the door shares them.

### Out of scope

- The tunnel for a Linux host (designed in `design.md`, not built).
- Any change to how the plugin chooses accounts for the operator's own sessions.

## Capabilities

### New Capabilities

- `door-mode`: serving jobs through a per-job address and pass.

### Modified Capabilities

- `credential-refresh`: one renewal at a time across processes.
