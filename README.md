# opencode-claude-accounts

[![CI](https://github.com/mrmm-labs/opencode-claude-accounts/actions/workflows/ci.yml/badge.svg)](https://github.com/mrmm-labs/opencode-claude-accounts/actions/workflows/ci.yml)

Self-contained Anthropic auth provider for OpenCode using your Claude Code credentials — no separate login or API key needed.

## Screenshots

Taken by every release from demo accounts: one capture of the real TUI (`scripts/tui-capture/`) and one rendered image per feature (`scripts/screenshots.ts`). These always show the latest release.

![The real OpenCode TUI, with a demo account](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest/download/tui.png)

| Sidebar                                                                                                                                                 | Forecast                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| ![Sidebar: accounts as a tree, gauges and reset countdowns](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest/download/sidebar.png) | ![Forecast](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest/download/forecast.png) |

![Account picker](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest/download/picker.png)

![claude_accounts_status tool](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest/download/status.png)

## How it works

The plugin registers its own auth provider with a custom fetch handler that intercepts all Anthropic API requests. It reads OAuth tokens from the macOS Keychain (or `~/.claude/.credentials.json` — or `$CLAUDE_CONFIG_DIR/.credentials.json` if that env var is set — on other platforms), caches them in memory with a 30-second TTL, and handles the full request lifecycle — no builtin Anthropic auth plugin required. On macOS, multiple Claude Code accounts are detected automatically and can be switched via `opencode auth login`.

It also syncs credentials to OpenCode's `auth.json` as a fallback (on Windows, it writes to both `%USERPROFILE%\.local\share\opencode\auth.json` and `%LOCALAPPDATA%\opencode\auth.json` to cover all installation methods). If a token is near expiry, it refreshes directly via Anthropic's OAuth endpoint (zero LLM tokens consumed), falling back to the Claude CLI if the direct refresh fails. Background re-sync runs every 5 minutes.

The engines inside the plugin, the files they share, and the path of one
request (with diagrams) are in [docs/architecture.md](docs/architecture.md).

## Prerequisites

- Claude Code installed and authenticated (run `claude` at least once)
- OpenCode installed

macOS is preferred (uses Keychain). Linux and Windows work via the credentials file fallback.

## Installation

**For Humans**

**Option A: Let an LLM do it**

Paste this into any LLM agent (Claude Code, OpenCode, Cursor, etc.):

```
Install the opencode-claude-accounts plugin and configure it by following: https://raw.githubusercontent.com/mrmm-labs/opencode-claude-accounts/main/installation.md
```

**Option B: Manual setup**

1. **Download the release archive** from [GitHub](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest), check it and unpack it. Set `VERSION` to the newest release:

   ```bash
   VERSION=5.6.0
   DIR="$HOME/.local/share/opencode-plugins"
   NAME="opencode-claude-accounts-$VERSION.tgz"
   URL="https://github.com/mrmm-labs/opencode-claude-accounts/releases/download/v$VERSION"

   mkdir -p "$DIR" && cd "$DIR" &&
     curl -fLO "$URL/$NAME" &&
     curl -fLO "$URL/$NAME.sha256" &&
     shasum -a 256 -c "$NAME.sha256" &&
     npm install --prefix "$DIR" --ignore-scripts "./$NAME"
   ```

2. **Add the plugin** to `~/.config/opencode/opencode.json`, as an absolute path. OpenCode 1 uses the key `plugin` instead of `plugins`:

   ```json
   {
     "plugins": [
       "/home/you/.local/share/opencode-plugins/node_modules/opencode-claude-accounts"
     ]
   }
   ```

   > Releases are on GitHub, not on npm. To update, run step 1 with the new version and restart OpenCode. If your config still names `opencode-claude-accounts@latest`, replace that entry with the path.

3. **Use it** — just run OpenCode. The plugin handles auth automatically using your Claude Code credentials.

**For LLM Agents**

See [installation.md](installation.md) for step-by-step agent instructions.

## Usage

Just run OpenCode. The plugin handles auth automatically — it reads your Claude Code credentials, provides them to the Anthropic API, and refreshes them in the background. If your credentials aren't OAuth-based, the plugin falls through to standard API key auth.

## Supported models

13 supported models. Run `pnpm run test:models` to verify against your account.

| Model                      |
| -------------------------- |
| claude-fable-5             |
| claude-haiku-4-5           |
| claude-haiku-4-5-20251001  |
| claude-opus-4-5            |
| claude-opus-4-5-20251101   |
| claude-opus-4-6            |
| claude-opus-4-7            |
| claude-opus-4-8            |
| claude-opus-5              |
| claude-sonnet-4-5          |
| claude-sonnet-4-5-20250929 |
| claude-sonnet-4-6          |
| claude-sonnet-5            |

## Credential sources

The plugin checks these in order:

1. macOS Keychain (all `Claude Code-credentials*` entries — multiple accounts are detected automatically)
2. `~/.claude/.credentials.json` (fallback, works on all platforms; if `CLAUDE_CONFIG_DIR` is set, reads `$CLAUDE_CONFIG_DIR/.credentials.json` instead)

### A token mounted as a file (OpenCode 2)

For a host with no one at it, such as a container, create a long-lived token with `claude setup-token`, put only that token in a file, and name the file:

```bash
export CLAUDE_CODE_OAUTH_TOKEN_FILE=/run/secrets/claude-token
```

While the variable is set, that file is the only account. The Keychain, `.credentials.json` and any stored API key are not used. No `opencode auth login` is needed. This works with OpenCode 2 only: OpenCode 1 starts a login plugin only after a login was stored.

- Mount the file read-only and make it readable by the user that runs OpenCode, and by no one else. Anyone who can read the file or the process can use the account.
- Revoke the token when it is no longer used.
- The token is never renewed, copied or logged. Replace the file to use a new one: it is picked up within 30 seconds, without a restart.
- A missing, malformed or refused token fails the request with the reason. There is no fallback to another login.
- Quota is only known from the first answer on. Door mode does not lend this account.

## Multiple accounts (macOS)

If you have [multiple Claude Code accounts](https://gist.github.com/KMJ-007/0979814968722051620461ab2aa01bf2) authenticated on macOS, the plugin detects all of them from the Keychain automatically. Each account is labeled by its subscription tier (Claude Pro, Claude Max, etc.).

To switch accounts:

```bash
opencode auth login
```

Select "Switch Claude Code account" and pick the account you want to use. Your selection is persisted across sessions.

If only one account is found, the switcher is hidden and the plugin uses it directly.

## Balancing across accounts

The switcher's first row is **Auto — balance across accounts**. Pick it and the
plugin chooses the account itself, moving off one when it runs out of quota.
Pick a named account instead and that choice is pinned and persisted, exactly as
before.

Switching is hot. The access token is resolved per request, so a move takes
effect on the very next call — no provider reload, no OpenCode restart. Nothing
rotates until you turn it on:

```jsonc
{
  "autoSwitch": true, // off by default
  "switchAt": 0.95, // abandon an account at this utilisation
  "switchWindow": "binding", // "5h" | "7d" | "binding" (whichever is closer to its limit)
  "switchOn429": true, // also move when Anthropic actually refuses
  "strategy": "sticky",
}
```

### Strategies

| Strategy       | Chooses                                          |
| -------------- | ------------------------------------------------ |
| `sticky`       | the current account until it is spent (default)  |
| `priority`     | the first listed that is usable                  |
| `least-loaded` | whichever has the most quota headroom            |
| `least-used`   | whichever has served fewest requests (usage log) |
| `round-robin`  | the next one each time, in listed order          |
| `weighted`     | by `weights`, interleaved (smooth weighted RR)   |
| `random`       | uniform choice                                   |
| `p2c`          | samples two at random, keeps the emptier         |
| `expiring`     | the one whose unused weekly quota resets soonest |

`expiring` spends weekly allowance that would otherwise be lost: it scores each
account by unused weekly share per hour left before the weekly reset, so an
account at 15% with 11 hours to go wins over one at 3% with 6 days to go.

`least-loaded` reads Anthropic's view of consumption; `least-used` reads ours.
They differ usefully: utilisation is weighted by how expensive each request was
and a request count is not, so one spreads spend and the other spreads turns.
`p2c` avoids the herd effect when several OpenCode windows decide independently
and would otherwise all pile onto whichever account currently looks emptiest.

**List order is priority order.** `priority` takes the first usable account,
`round-robin` walks them in that order, and ties break that way throughout.

The rotating strategies keep their cursor **per process**, so a series of short
`opencode run` invocations each start at the first account; spreading happens
across the requests within one session.

`sticky` is the default on purpose: Anthropic's prompt cache is **per account**,
so every move starts the new account's cache cold. The rotating strategies
spread load at the cost of cache hits — worth it when headroom matters more than
latency and input-token spend, and a bad trade otherwise.

### Pools and fallback

Pools are failover tiers, tried in order. A tier is only reached when every
account above it is spent, so "balance across these two, fall back to that one"
is:

```jsonc
{
  "autoSwitch": true,
  "pools": [
    {
      "name": "primary",
      "strategy": "least-loaded",
      "accounts": [
        "Claude Code-credentials-aaaa1111",
        "Claude Code-credentials-bbbb2222",
      ],
    },
    { "name": "reserve", "accounts": ["Claude Code-credentials"] },
  ],
}
```

A pool may override `strategy` and set per-account `weights`. Omit `pools`
entirely and every account forms one tier; set `accounts` instead to use a
subset, in preference order. Account names are Keychain sources — the values
`opencode auth login` shows, listable with
`security dump-keychain | grep 'Claude Code'`.

### Switching without interrupting the agent

Rotation is invisible to the agent by construction: the access token is resolved
per request inside the plugin's own `fetch`, so changing the active account
changes who serves the next call. Nothing is re-registered, no request is
cancelled, and neither the agent nor its subagents observe anything.

Choosing an account **through `opencode auth login` is different**, and is the
wrong door while work is in flight. Selecting there runs the auth hook's
`authorize()`; OpenCode re-initialises the provider, and anything running —
subagents included — is cancelled. Use the switcher when idle.

To change the selection mid-task, write the selection instead:

```bash
pnpm lb                 # what is selected, which presets and accounts exist
pnpm lb rr-12           # use a preset
pnpm lb "Team B"      # pin one account (label fragment or exact source)
pnpm lb auto            # balance, no pin
pnpm lb clear           # forget it; the config decides again
```

A running OpenCode re-reads the selection on its next request. Editing
`"preset"` in `claude-auth.jsonc` has the same effect, picked up within
`configReloadInterval`.

`autoSwitch` governs only whether the plugin moves on its **own** initiative
(threshold or refusal). An explicit selection is obeyed either way — otherwise
choosing a preset with `autoSwitch: false` would appear to do nothing.

### Tools

The plugin registers six tools, so the same surfaces are reachable from inside
a session:

| Tool                          | Does                                                                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude_accounts_status`      | who is serving now, what is selected, and each account's verdict with the reason                                                                                                          |
| `claude_accounts_switch`      | switch to a preset, an account, `auto`, or `clear`                                                                                                                                        |
| `claude_accounts_usage`       | per-account requests, share, refusals, latency, rotations                                                                                                                                 |
| `claude_accounts_burn`        | how fast a session (and its subagents), or every active session, drains the pool, and the odds it lasts to the reset, 5h and 7d (per account weekly use, reset and burn)                  |
| `claude_accounts_capacity`    | how many more concurrent subagents per model the pool carries until the reset, at P50/P80/P90, the tighter of the 5h and 7d windows (budget only; model choice stays with the dispatcher) |
| `claude_accounts_work_report` | tokens, utilisation and burn rate of finished work; stored as a training sample for the capacity advice                                                                                   |

The capacity advice uses Holt damped smoothing, a seeded block bootstrap and the forecast's simulator; `capacityConfidence` (default 0.9) picks the percentile it advises at, and `capacityWarn` toasts when a new subagent starts past it. Past subagents' paces are learned from the usage log and `work.jsonl`.

They register through the plugin's own `tool` hook rather than a separate MCP
server: an MCP server would be another process with its own lifecycle and its
own entry in `opencode.jsonc`, exposing functions that already live in this
process and read this plugin's state.

`claude_accounts_switch` is transparent in the way that matters — it writes the
selection file, so nothing is re-registered and nothing in flight is cancelled.

They are not free. Every description sits in the model's context for the whole
session, and the agent can call them, which means it can move accounts on its
own. `"tools": false` turns the set off and leaves the CLI.

### Per-session accounts

Subagents arrive as their own OpenCode sessions, so binding an account per
session lets N parallel subagents run on N accounts instead of queueing against
one subscription — and each session keeps its account, so the per-account prompt
cache stays warm rather than following a global rotation.

```jsonc
"bindBy": "session"   // or "none" for one account per process
```

A session keeps its account while that account is usable and moves only when its
own is spent; other sessions are untouched. The binding is per process and not
persisted — a session id means nothing in a later one. Mechanically, the session
id travels from `chat.headers` to the plugin's `fetch` on an internal header
which is stripped before the request leaves, and that session's token is resolved
against its own account, never by mutating the globally active one — doing that
would let concurrent sessions hand each other the wrong token.

### Pins

Selecting one specific account is a pin, and a pin is honoured from the next
request, in running sessions too, whether or not a preset names the account: the
balancer will not move off it on threshold or refusal. A pin on an account that is
gone or logged out is ignored.

```jsonc
"pinBlocksRotation": true
```

Choosing something else still applies immediately. Set `false` to make a pin only
a starting point. Note that only an _explicit_ choice creates a pin — provider
auth running with no selection no longer records one, because doing so silently
froze the balancer on a rate-limited account.

### New accounts and ids

A new login needs no restart and no preset edit: once every account of the chosen
preset is spent, an account that no preset names serves next, before any paid
credit. To keep one out, list the accounts you do want in `accounts`. Accounts
lent through `door` never join.

Manage accounts, "Change the id of ...", renames an account's id. Presets, groups
and other settings follow, and the old id stays as an alias so past usage counts.

### Presets

A preset is a named arrangement — which accounts, in what order, under which
strategy — offered as a row in `opencode auth login` above the individual
accounts. Selecting one is remembered, and beats `preset` in the config.

```jsonc
"presets": {
  "rr-12": {
    "label": "LB round-robin Team 1,2",
    "strategy": "round-robin",
    "accounts": ["Team A", "Team B"]
  },
  "tiered": {
    "label": "Team 1+2, fall back to Team 3",
    "pools": [
      { "name": "primary", "strategy": "least-loaded", "accounts": ["Team A", "Team B"] },
      { "name": "reserve", "accounts": ["Team C"] }
    ]
  }
},
"preset": ""
```

An account is named either by its exact Keychain source or by any **unique
fragment of its label**, which is why the above reads `Team B` rather than
`Claude Code-credentials-bbbb2222`. A fragment matching more than one account is
refused rather than guessed. A preset declares either `accounts` or `pools`,
never both, so the effective set never depends on settings the preset did not
mention. An unknown preset name is ignored rather than fatal — a typo must not
silently narrow which accounts may serve requests.

`CLAUDE_AUTH_PRESET=<name>` selects one for a single run.

### Groups

A group names a set of accounts. It changes nothing on its own: it is a
shorthand, and a way to see related accounts together.

```jsonc
"groups": {
  "main": { "label": "Main", "accounts": ["acme-1", "acme-2", "acme-3"] },
  "alt": { "label": "Alternates", "accounts": ["acme-1-alt", "acme-2-alt"] }
},
"presets": {
  "main-only": { "strategy": "least-loaded", "accounts": ["main"] }
}
```

- **Routing.** Anywhere an account list is accepted — top-level `accounts`, a
  pool, a preset — an entry equal to a group name stands for that group's
  accounts, in order. Members are named like any other reference (id, source or
  label fragment). Groups do not nest, and an unknown name is ignored as before.
- **Sidebar.** With groups configured, the Claude Auth section shows one
  collapsible heading per group, in config order, with an aggregate line such as
  `5h 2.3/3 left · wk 0.4/3 left · 41% reqs`: room is counted in accounts
  (1.0 = one account's full window, an account with no reading counts as none),
  coloured by the worst member. Accounts in no group are listed under **Other**.
- **`claude_accounts_status`** prints the same aggregates per group.
- **Ids and names.** The key (`main`) is the group's id and is what presets
  reference; `label` is the name shown. Renaming a group from the TUI changes
  only the label, so no preset breaks.
- **Editing.** Manage accounts → **Groups**: create a group, tick its members
  (written as account ids), rename it, or delete it — the delete confirmation
  names any preset that routes to it. The preset editor shows a group's members
  as ticked; unticking one replaces the group with the members that stay.

### Usage telemetry

Every response is recorded — which account served it, the model, status,
duration, and the utilisation the headers reported — to
`~/.local/share/opencode/claude-auth/usage.jsonl`, along with every rotation.
The quota cache holds only the newest reading per account, so it answers "how
full is this account" but never "how much has it served, and how often was it
refused".

```
pnpm usage            # last 24h
pnpm usage -- 7d      # last 7 days
pnpm usage -- 1h --json
```

```
account                               reqs    share    429    err       avg     quota  last used
Claude Code-credentials-cccc3333         4      40%      0      0     835ms        0%  3m ago
Claude Code-credentials-aaaa1111         3      30%      0      0     718ms       97%  12s ago
Claude Code-credentials-bbbb2222         3      30%      0      0    1007ms        2%  9s ago

rotations: 11
  startup: 5
  quota-observed: 6
```

Storage is append-only JSONL rather than SQLite, unlike the token-optimizer
plugin: this plugin has no runtime dependencies and keeps none, and it is loaded
by OpenCode, which ships as a Bun binary, while its own tests run under
`node --test`. A native SQLite module risks failing to load in the first, and
`bun:sqlite` does not exist in the second. The file is capped and rolls over to
`.1`; `least-used` reads it through a 30s cache so telemetry never costs more
than the thing it measures.

### Web search

On OpenCode 2 the plugin offers a web search provider, so searches use the same
accounts as your chats instead of a separate search key. Select it in
`opencode.jsonc`:

```jsonc
"websearch": { "provider": "claude-accounts" }
```

Each search is one Haiku request that uses Claude's own search tool. It is
balanced, retried and limited like any other request, and it is recorded under
the agent name `websearch` in the usage log, the metrics and the traces. It
counts against the session that asked when OpenCode reports the search as a
tool call, and stands alone otherwise. The recorded cost covers tokens only,
not Anthropic's API price per search.

### What is in the prompt

Every request carries a system prompt, a tool schema for each registered tool,
and the conversation. The first two are paid on every turn regardless of what
you type, and they are invisible — `captureRequests` records them so they can be
measured.

```jsonc
{ "captureRequests": "shape" } // off | shape | full | messages
```

| level      | records                                                                                |
| ---------- | -------------------------------------------------------------------------------------- |
| `off`      | nothing. The default.                                                                  |
| `shape`    | sizes, hashes and an 80-character head. No text.                                       |
| `full`     | the above plus the system text, so a block can be traced to the file that produced it. |
| `messages` | the above plus **the conversation itself, verbatim on disk**.                          |

Records land in `~/.local/share/opencode/claude-auth/requests.jsonl`. Then:

```bash
pnpm prompt              # the most recent request
pnpm prompt -- --all     # aggregated across every captured request
```

The report breaks the system prompt into blocks, largest first, with the file
each one came from; lists the per-tool schema cost with descriptions broken out;
and separates fixed overhead from conversation, noting how much is cacheable.

`shape` and `full` never record message content — two tests assert a known
string cannot appear in the output at either level. `messages` exists for the
times that is the actual question ("what is being sent?"), and it writes your
conversation to a plain-text file. It is hot-reloadable like every other
setting, so the intended use is to turn it on in the config file, reproduce the
one thing you need to see, and turn it straight back off. Nothing enables it for
you, and no other level implies it.

Blocks composed programmatically by OpenCode report as `unattributed`, which is
the useful answer: no file is responsible for them.

### Assistant prefill refusals

Some models answer 400 `This model does not support assistant message prefill.
The conversation must end with a user message.` OpenCode sends a trailing
assistant message when a turn was interrupted, so the next request inherits it
and the session wedges: each retry rebuilds the same body and fails identically.

```jsonc
{ "retryPrefillError": true }
```

Once enabled, that specific 400 -- and no other -- triggers one retry with the
trailing assistant turn removed. Off by default because it is lossy: the partial
turn the model was being asked to continue is dropped. On a model that refuses
prefill that turn cannot be sent at all, so the choice is between losing it and
a session that cannot proceed.

Every outcome is logged, because the request that succeeded is not the request
the session composed and nothing else says so:

| event                   | level | meaning                                                                          |
| ----------------------- | ----- | -------------------------------------------------------------------------------- |
| `prefill_detected`      | warn  | the 400 was seen and matched                                                     |
| `prefill_recovered`     | warn  | retried without the trailing turn and it worked; carries `droppedAssistantTurns` |
| `prefill_retry_failed`  | error | retried and the model still refused; carries the new status                      |
| `prefill_retry_skipped` | error | nothing safe to strip, with the reason                                           |

A recovery also raises a toast, for the same reason a silent account switch
does: it changes what was sent.

It refuses to act when there is nothing safe to do: a body it cannot parse, one
that does not actually end with an assistant turn, or one that is _only_
assistant turns, where stripping would send an empty conversation and trade a
clear error for a baffling one. Those cases log `prefill_retry_skipped` rather
than failing quietly.

### When an account is spent

Health is derived from the rate-limit headers Anthropic returns on every
response, so nothing extra is stored and nothing expires by guesswork: an
account is spent when `utilization >= switchAt` or the server says `rejected`,
and it is healthy again once the window's own reset time passes. A refusal that
arrives without a reset time gets a bounded ejection instead, backing off on
each consecutive failure (`ejectFor`, default 5m).

When every account in every tier is spent, the plugin stays put rather than
thrashing — moving would only start a cold prompt cache on an account that will
refuse the request too. That decision is recorded as `rotate_skipped_all_spent`
in the debug log, naming the account that frees up first; the existing quota
advisory toast is what surfaces it on screen.

Rotation is evaluated after each response and after a refusal, so a spent
account is noticed on the next request rather than while the session sits idle.

Every automatic move raises a toast naming the new account, because the
provider/model label is applied once when OpenCode loads its config and cannot
be rewritten mid-session — without the toast the switch would be invisible.

A rotation is deliberately **not** persisted. The file behind the switcher holds
the account _you_ chose; letting one OpenCode window's exhaustion rewrite it
would move every other window too, and would erase a pin you set on purpose.

## Door mode: lending accounts to jobs

An automation host on the same machine can let its jobs use your accounts without
giving them a login. The door is a separate process of this package. It opens an
address on 127.0.0.1 and a temporary pass for each job, chooses the account, renews
its login and sends the call the way the plugin does.

Nothing is lent until you enable an account in `claude-auth.jsonc`:

```jsonc
{
  "door": {
    "accounts": {
      "<account id>": {
        "enabled": true,
        "limit5h": "85%", // default
        "limit7d": "85%", // default
        "paidExtra": false, // default
        // "paidExtraDailyMaxUsd": 5 // required when paidExtra is true
      },
    },
  },
}
```

These limits apply to jobs only; they do not change how your own sessions choose an
account. An account whose use is unknown or out of date is not lent. An unknown
setting, or paid extra without a daily maximum, stops the door from starting.

For a run that must not renew a login, set `"runMinutes"` (at most 1440) beside
`"accounts"`. The door then starts only when every lent login stays valid for that long
plus 15 minutes, never renews one, and refuses calls once the time is over. Start the door
again for another run.

A `claude-auth.jsonc` in the socket's folder wins over the one in OpenCode's folder. Its
`door` section replaces the other one whole, so a host can lend accounts without a change
to the config your sessions read. The door does not start when that file cannot be read or
has no `door` section.

Start it with Node 22, `node dist/door/main.js <socket>`, with the socket in a folder only
you can open; it refuses another Node version. It prints `ready`, then takes:

| Call                 | Body                           | Answer                         |
| -------------------- | ------------------------------ | ------------------------------ |
| `POST /jobs`         | `{ job, models, ttlSeconds? }` | `{ baseURL, pass, expiresAt }` |
| `DELETE /jobs/<job>` |                                | 204; the pass stops at once    |

A job may send only plain model calls: its own tools, no fast mode, service tier or
server tools. A prompt over 200,000 tokens, or with an image or document given by link, is refused unless
paid extra is booked for it.
When its pass expires, the job's address closes and calls under way end.

When every lent account is at its limit, a call gets a 429 with
`x-door-wait-until` (Unix seconds), so the host can pause the job until then. From
code, import `openDoor` from `opencode-claude-accounts/door`.

## In the TUI

The plugin that owns the accounts cannot draw anything: `PluginInput.tui` is
`never`. Drawing is a separate plugin kind, loaded from its own config file into
the TUI process, so `tui/claude-auth-tui.tsx` is a second entry point. The two
share state only through files on disk -- the selection file, the quota cache,
the telemetry log and the config -- which is why nothing here needs the server
plugin to be running in the same process.

Install by adding its absolute path to `~/.config/opencode/tui.json`:

```jsonc
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": ["/absolute/path/to/tui/claude-auth-tui.tsx"],
}
```

It uses the host's `@opentui/solid`; the server plugin keeps its zero runtime
dependencies, because the two never share a module.

### Always on screen

A chip beside the prompt:

```
⇄ rr · Main → Team 2 · 5h 24%
```

The strategy of the preset in force (`rr` is round-robin; a preset with no
strategy shows its name, auto shows `auto`, a pin shows `📌 pinned`), the
group and account that served this session's last request, and the account's
5-hour utilisation. A session with no request yet shows the account that served
last anywhere. An account in no group shows no group. Only the 5h window: it is
the one that moves during a session, and this sits next to an input box.

A section in the sidebar, where there is room for the rest:

```
Claude Auth (balancing - rr-123 · 1 off)
  ●  Team 2   5h 24% 2h10m · wk 57% 3d4h · 44% reqs
  ·  Team 1   refused · 5h 104% 1h41m · wk 57% 3d4h · 28% reqs
  ·  Team 3   5h 24% 2h55m · wk 57% 5d2h · 27% reqs
```

The duration after each percentage is the time left on that window, taken from
the `-reset` header that account itself last returned -- so the two windows
count down independently, and so do the accounts, which is what distinct weekly
anchors look like. The prompt chip omits it; there is no room beside an input
box.

A window whose reset has passed reads `0%` rather than the figure cached before
the turnover, and stops reporting `refused`. The account switcher already showed
it that way, and one number rendered two different ways across two surfaces is
worse than either way of showing it.

Colour means load and nothing else -- green below the warning threshold, yellow
at it, red at the window or while being refused, muted when nothing has been
read. Which account is serving is the filled marker and the brighter name. Two
facts on two channels: colouring by "is it serving" made a healthy idle account
and an exhausted one look identical, which is the one comparison this list
exists to support.

The thresholds are the configured `quotaWarnAt` and `quotaWeeklyWarnAt`, so the
colour cannot disagree with the toast the plugin would raise.

Request share is there because quota percentages cannot answer "is the balancer
actually spreading load": two accounts can sit at the same utilisation while one
serves everything.

Both refresh every four seconds, from two small file reads. The Keychain is
touched at start-up and when a picker opens, never on the poll.

### Commands

`/cc` opens a picker of every sub-command, and each sub-command also has its own
slash entry, `/cc-<name>`. OpenCode completes only a slash command's name, never
what follows it, so there are two completions:

- **Typing `/cc-`** lists every sub-command in OpenCode's own `/` list, each with
  what it does and its usage (`switch account or preset · /cc-switch
<account|preset|auto|clear>`).
- **The pickers** complete what comes after. A command with missing arguments
  asks for each one as a searchable picker of live values (account names, preset
  names, settings) or a prompt for free text. Escape at any step cancels with
  nothing done.

Typing everything is the fast path: `/cc-switch work` and `/cc switch work` do
the same, and run without a dialog. With `/cc`, a unique prefix is enough
(`/cc sw`) and an ambiguous one (`/cc s`) opens the picker with only the
matches. A value that matches nothing lists the valid ones and asks again.
Optional arguments take their default when typed and are offered when you came
through the picker.

Windows are `1h`, `6h`, `24h` (the default) and `7d`.

<!-- commands:start -->

| Command                                     | What it does                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| `/cc-switch <account\|preset\|auto\|clear>` | choose a preset, Auto, or pin one account                              |
| `/cc-accounts`                              | enable or disable, rename, assign IDs, set ceilings, edit presets      |
| `/cc-presets`                               | the preset editor on the Manage accounts menu                          |
| `/cc-credits <allow\|decline>`              | allow or decline spending paid overflow in this session                |
| `/cc-reserve <on\|off>`                     | let this session spend accounts past their ceiling                     |
| `/cc-stats [1h\|6h\|24h\|7d]`               | usage per session over a window                                        |
| `/cc-tokens`                                | per-session token breakdown and the fix report                         |
| `/cc-cache [1h\|6h\|24h\|7d]`               | hit rate, cost saved, misses by cause; change cacheTtl, contextEditing |
| `/cc-optimize`                              | ask the agent for a fix plan                                           |
| `/cc-debug`                                 | what the balancer is actually doing, right now                         |
| `/cc-requests [1h\|6h\|24h\|7d]`            | requests over a window; open one to see the path it took               |
| `/cc-config <setting> <value>`              | change a setting that applies without a restart                        |
| `/cc-help`                                  | every sub-command with its usage                                       |

<!-- commands:end -->

The palette has one entry per sub-command (`Claude › <Area> › <Verb>`, plus
`Open /cc`), and the `<leader>` keys stay: `<leader>a` switches account,
`<leader>A` manages accounts, `<leader>s` shows usage by session and
`<leader>c` edits settings.

#### Migrating

`/claude` is gone, with no alias. Every `/claude <x>` is `/cc-<x>` or `/cc <x>`.
The v3 commands that were renamed in 4.0 map straight to the new names:

| was                                       | now                                  |
| ----------------------------------------- | ------------------------------------ |
| `/claude <x>`                             | `/cc-<x>` or `/cc <x>`               |
| `/cc-account` (v3)                        | `/cc-switch`                         |
| `/cc-accounts` (v3)                       | `/cc-accounts` (unchanged)           |
| `/cc-presets` (v3)                        | `/cc-presets` (unchanged)            |
| `/cc-stats`, `/cc-cache`                  | `/cc-stats`, `/cc-cache` (unchanged) |
| `/cc-debug`, `/cc-requests`, `/cc-config` | unchanged                            |
| `/tokens` (v3)                            | `/cc-tokens`                         |
| `/optimize` (v3)                          | `/cc-optimize`                       |

The two per-session toggles that lived in the account picker are also
`/cc-credits` and `/cc-reserve` (they are still in the picker, too).

### /cc-switch

Presets, then Auto, then the individual accounts, each with its quota. Picking
one writes the selection file and nothing else -- no `authorize()`, no
`auth.json` rewrite, no provider rebuild. That is the whole reason it exists
next to the provider auth flow, which does all three.

Two per-session toggles live here, under "This session": **Paid credits**, and
**Use reserved quota** -- the latter lets this one session spend an account past
its ceiling, while every other session still obeys the global `capMode`. Both
are written to disk, since the balancer runs in a different process and would
never see a flag set in the TUI.

The agent's `claude_accounts_use_reserve` tool can turn the override off, but turning it
on is refused unless `agentReserve: true` is set: reserved quota may be a
teammate's share, so spending it is the operator's call by default.

### /cc-accounts

- **Accounts in use** -- each row shows the account's **ID first, then its
  display name**, with a used-vs-ceiling bar per window and a `reserved` marker
  when it is past its ceiling. Selecting a row includes or excludes it, writing
  the `accounts` allow-list, where an empty list means "all": disabling one
  writes the others explicitly, re-enabling everything writes `[]` again rather
  than pinning today's set, and disabling the last one is refused.
- **Assign IDs** -- shown when any account has no stable id yet. Previews the
  source → id rewrite, then on confirm runs the one-time migration (which backs
  the config up first) so quota, presets and caps key by id from then on.
- **Ceilings** -- set each account's `maxUsage` per window (5h / 7d), written to
  `accountIds.<id>.maxUsage`; an empty value clears it (inherit = no ceiling).
- **Re-read the Keychain** -- pick up an account added or removed since the
  session started, without restarting.
- **Rename** -- writes `accountNames`. An empty name clears the override and
  returns the account to its derived name.
- **Presets** -- create, delete, change the strategy, toggle which accounts
  belong, and set per-account `maxUsage` ceilings and the preset's `capMode`
  override. A preset's accounts are _references_, resolved the way the balancer
  resolves them, so a hand-written `"Acme 1"` is understood and preserved;
  references that resolve to nothing are listed as `[?]` and can be removed.

### /cc-requests

The requests of the chosen window (24 hours by default), newest first: time, account, model, status,
tokens, cache share and duration, with a flag when something unusual happened
(`rotated`, `all spent`, `prefill fixed`, `re-auth`, `feature dropped`). It opens
on the current session; the first row switches to all sessions.

Select a request to see its trace: how its account was chosen, which rewrites
applied (1h cache markers, context editing), every retry or recovery branch in
the order it happened, the status it ended with, its token and cache counts,
and the account's quota after it. These are the steps of the request-flow
diagram in [docs/architecture.md](docs/architecture.md). Requests logged before
this version show no path.

### /cc-cache

Cache efficiency over the window (24h by default), as one block per account and per session:
hit rate, cache reads / writes / uncached input, and the top miss causes
(account switch, TTL expired, prefix change, …) with the tokens each rewrote.
The figures come from the usage log's per-request token counts, which the quota
cache cannot see.

With `captureRequests` on, each request is joined to its captured shape, and a
miss inside the TTL gets a sharper cause: **compaction** (the conversation
collapsed from more than 10 messages to 3 or fewer, or the system prompt
changed and the input shrank), **tool list changed** (the tool definitions
differ), **per-prompt context toggled** (system and tools held but the first
user message changed; see [Per-prompt system blocks](#per-prompt-system-blocks))
and, for anything else, **prefix change**. Without a capture every miss inside
the TTL is a prefix change.

The first block, **Impact**, prices the same 24h: hit rate, the share of input
cost caching saved versus no cache (read 0.05×/0.1×, 5m write 1.25×, 1h write
2×), misses by cause with their share of cost, and one row per optimisation
setting (`cacheTtl`, `contextEditing`, `bindBy`, `strategy`, `capMode`) with
what it did — e.g. how many requests went out with 1h markers or with context
editing. Selecting a setting row changes it in place; it is live within the
config reload interval.

### /cc-config

The settings in four sections -- Balancing, Quota, Tokens, Diagnostics --
each row carrying its label, current value, description and config key, so
anything seen here can still be found in the file.

Keys with a fixed vocabulary are chosen from a list, so a typo is not
expressible. Ratios and durations are typed and validated before the write, and
the validation is strict on purpose: `sanitize()` never rejects, it falls back
to the default, so asking it "did you keep this" answers yes to everything and
would write `switchAt: "abc"` as 0.95 while reporting success.

Keys that need a restart are not offered at all. An editor that appears to work
and changes nothing until restart is worse than no editor.

### /cc-stats

Sessions from the window (24 hours by default), newest first. Selecting one opens its detail:
rate as well as count, failures broken down by status, the slowest request
alongside the average, per-account share, and how far each account's 5h window
moved while it ran.

That last figure is labelled an upper bound rather than a cost. The window is
consumed by every session at once, so attributing its movement to one of them
would be a lie.

With `captureRequests` on it also reports request size split into system, tools
and messages, which separates the overhead paid on every request from the
conversation. Token figures are shown as `~`, from four bytes each -- a rule of
thumb that holds badly for code and JSON, which is most of a system prompt.

The token view's "Last request" section shows the newest captured request of the
session on screen, not of whichever session sent last. The 7-day totals sum the
turns inside the window, so a long-running session counts only its recent turns.

If `~/.local/share/opencode/work-report.json` exists, the token view adds a
"Work mix" section: cost and weekly-quota points per kind of work (commit, edit,
explore, …), and what the same steps would cost on the models a routing policy
assigns. The plugin only displays that file; another tool writes it, as a JSON
object with `cost_usd`, `quota_points`, optional `policy_cost_usd` /
`policy_quota_points`, and `rows` of `{class, steps, cost_usd, quota_points, …}`.

### Writes

Every screen writes the same way: surgically into the JSONC, via a temp file and
a rename, then the config cache is dropped so the next read is the file rather
than the answer it gave a moment ago.

Surgical because this file is JSONC and its comments are the only documentation
at the point of use; a parse-and-serialise round trip would delete every one.
The writer tracks strings, line and block comments and brace depth, so a key
named inside a comment, or nested inside `presets`, is never mistaken for the
top-level one. A scan that reaches end of file is refused rather than written.

### Strategy parameters

Most strategies take none: `round-robin`, `random` and `p2c` are fully described
by the account list. The rest read something:

| strategy                     | parameter                      | where                               |
| ---------------------------- | ------------------------------ | ----------------------------------- |
| `sticky`                     | `switchAt`, `switchWindow`     | `/cc-config` -> Balancing           |
| `least-loaded`, `least-used` | `switchWindow`, `quotaMaxAge`  | `/cc-config`                        |
| `priority`                   | the order of the accounts list | the order they appear in `accounts` |
| `weighted`                   | `weights`, per account         | the preset, or top level            |

```jsonc
{
  "presets": {
    "mostly-a": {
      "strategy": "weighted",
      "accounts": ["Acme 1", "Acme 2"],
      "weights": { "Acme 1": 3, "Acme 2": 1 },
    },
  },
}
```

### Defaults and overrides

The top-level settings are defaults. A preset overrides what it names and
inherits the rest, so an arrangement that needs to switch at 80% does not
require editing the global before selecting it and again afterwards:

```jsonc
{
  "switchAt": 0.95,
  "presets": {
    "careful": {
      "strategy": "weighted",
      "accounts": ["Acme 1", "Acme 2"],
      "weights": { "Acme 1": 3 },
      "switchAt": 0.8,
    },
  },
}
```

A preset may override `strategy`, `weights`, `autoSwitch`, `switchAt`,
`switchWindow` and `ejectFor`. Anything it does not name is inherited, including
weights -- one rule, no exceptions to remember. Its own weights _replace_ the
defaults rather than merging, so the ratio can be read from the preset alone.

`/cc-accounts` -> a preset shows each of these with its value and whether the
preset set it or inherited it. That distinction matters: "Switch at: 0.95"
alone cannot tell a deliberate 0.95 from an inherited one, and the two diverge
the moment the default changes. Every knob can be cleared back to inheriting.

Weights are edited per account as a `1 / 2 / 3 / 5` cycle, offered only when the
strategy is `weighted` -- a ratio beside a strategy that ignores it is a control
that appears to do something and does not. Weight 1 is the default and is not
stored.

Pool-based presets keep their own per-tier weights, unchanged.

### Irreversible actions

Deleting a preset asks first, naming what goes with it. Everything else in the
TUI is one selection away from being put back -- a toggled account, a rename, a
changed strategy -- so only the delete is gated. A confirmation on a reversible
action is noise that teaches the eye to skip confirmations.

Two refusals are not confirmations but hard stops, because obeying them would do
the opposite of what was asked: disabling the last enabled account (an empty
allow-list means "all") and removing the last account from a preset (a preset
matching nothing is fallen through silently).

### Getting back

Select screens carry a `← Back` row. Escape in a text box returns to the screen
that opened it; escape in a list closes outright.

The asymmetry is the API's rather than a preference. `TuiDialogStack.replace()`
discards the stack and installs one item, and fires every existing `onClose`
_before_ doing so -- so `onClose` cannot distinguish "escaped" from "moved
forward", there is nothing to pop, and no dialog-scoped keybinding is exposed.
Text boxes get escape-to-return through `onClose` with two guards (one
suppressing deliberate navigation, one making each handler single-shot, since
without either it is a loop). Lists get a visible row instead, which needs no
guards and can be seen rather than remembered.

### What the TUI cannot do

- **Change the provider label under the prompt.** `Anthropic (LB: rr-123)` is
  the provider name, written once per instance by the `config` hook, and
  `TuiState.provider` is `readonly` with no setter. It is a start-up snapshot,
  which is why the chip and the sidebar exist. It also describes the _policy_,
  never the account serving -- under a preset that changes constantly.
- **Edit `pools`.** See above.
- **Edit the keys consumed once at start-up**: `debug`, `logLevel`,
  `logEvents`, `logMaxSize`, `logKeep`, `tools`, `accountLabel`, `contextLimit`.

## The reported Claude Code version

Anthropic gates models on the client version a request claims to be. A model
released behind a newer gate is refused outright:

```
Claude Code 2.1.217 does not support this model;
version 2.1.280 or newer is required.
```

So the version is **read from the installed `claude` CLI** rather than
hardcoded, because a hardcoded one is an expiry date: it works until a model
ships behind a newer gate, then blocks exactly that model while everything
else keeps working — the hardest kind of stale to notice.

|                         |                                                            |
| ----------------------- | ---------------------------------------------------------- |
| `ANTHROPIC_CLI_VERSION` | wins outright, for pinning                                 |
| `claude --version`      | used when the CLI is on PATH                               |
| `FALLBACK_CC_VERSION`   | when it is not; raise it when it starts blocking something |

A test asserts the fallback is not older than a gate already known to ship, so
it cannot quietly rot back into the same failure.

## OpenCode integration points

What this plugin attaches to, and the constraint each surface turned out to
carry. Recorded because several of them are not documented and cost a
measurement to establish.

| surface                    | used for                                                                    | constraint                                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auth.loader`              | supplying credentials per request                                           | —                                                                                                                                                                        |
| `auth.methods[].authorize` | the account switcher in `opencode auth login`                               | its callback returns credentials, which OpenCode persists; the server does **not** dispose anything on success (`provider/auth.ts` → `Auth.set` → `writeJson`, no event) |
| `config` hook              | decorating the provider name with the active arrangement                    | runs once per instance. Never invents a provider entry: doing so crashed every provider on 1.18.30                                                                       |
| `chat.headers`             | stamping the session id so a session can keep one account                   | the marker is stripped centrally before the request leaves                                                                                                               |
| custom `fetch`             | routing, telemetry, quota reading, the prefill retry                        | the only place that sees a response, so every measurement originates here                                                                                                |
| `tool`                     | `claude_accounts_status`, `claude_accounts_switch`, `claude_accounts_usage` | loaded by dynamic import: a static one cancels 28 node:test subtests                                                                                                     |
| `event`                    | idle-time rotation                                                          | —                                                                                                                                                                        |
| TUI `slots`                | the chip and the sidebar section                                            | `session_prompt_right` and `sidebar_content`; a separate plugin kind, `PluginInput.tui` is `never`                                                                       |
| TUI `keymap.registerLayer` | the four commands and their keys                                            | global commands only; no dialog-scoped binding exists                                                                                                                    |
| TUI `ui.dialog`            | every screen                                                                | `replace`/`clear`, not `open`/`close`; replaces the stack rather than pushing                                                                                            |
| TUI `ui.DialogPrompt`      | the three text boxes                                                        | declares `onCancel` and never calls it; escape is the stack's, via `onClose`                                                                                             |
| TUI `ui.DialogSelect`      | every list                                                                  | option text is `title`, not `label`; `category` renders as a real heading                                                                                                |
| TUI `theme.current`        | the health colours                                                          | `success`, `warning`, `error`, `text`, `textMuted`                                                                                                                       |

The SDK is pinned to the running binary's exact version. Three different
versions were in play at one point -- the lockfile held 1.2.27, a sibling
checkout 1.17.1, the binary 1.18.31 -- so the TUI entry had been written against
types matching nothing that runs.

## Troubleshooting

| Problem                                             | Solution                                                                                                                                        |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| "Credentials not found"                             | Run `claude` to authenticate with Claude Code first                                                                                             |
| "Keychain is locked"                                | Run `security unlock-keychain ~/Library/Keychains/login.keychain-db`                                                                            |
| "Token expired and refresh failed"                  | The plugin refreshes it itself, then through the `claude` CLI for a session that may spend paid credit. Otherwise run `claude` to sign in again |
| Not working on Linux/Windows                        | Ensure `~/.claude/.credentials.json` exists (or `$CLAUDE_CONFIG_DIR/.credentials.json` if that env var is set). Run `claude` to create it       |
| Keychain access denied                              | Grant access when macOS prompts you                                                                                                             |
| Keychain read timed out                             | Restart Keychain Access (can happen on macOS Tahoe)                                                                                             |
| "Credentials are unavailable or expired"            | Run `claude` to refresh your Claude Code credentials                                                                                            |
| "Extra usage is required for long context requests" | Your conversation exceeded 200k tokens. See [Long context (1M)](#long-context-1m) below                                                         |
| Plugin not updating to latest version               | Install the new release archive, then restart OpenCode. See [Upgrading](installation.md#upgrading)                                              |

### Diagnostic logging

If you're hitting auth errors that are hard to reproduce, enable debug logging to capture the full auth flow:

```bash
export CLAUDE_AUTH_DEBUG=1
```

Restart OpenCode and reproduce the issue. The plugin writes structured JSON logs to `~/.local/share/opencode/claude-auth/debug.log`. All secrets (tokens, API keys) are automatically redacted — the log file is safe to paste into a GitHub issue.

To write logs to a custom path:

```bash
export CLAUDE_AUTH_DEBUG=/tmp/claude-auth-debug.log
```

Disable when done:

```bash
unset CLAUDE_AUTH_DEBUG
```

## Configuration

Settings live in `~/.config/opencode/claude-auth.jsonc`. Edits apply within a
few seconds — no new shell, no OpenCode restart, which is the main reason to
prefer it over environment variables.

```jsonc
{
  "debug": true, // true, false, or a log file path
  "logLevel": "info", // info | warn | error
  "logEvents": "", // "refresh,quota", "*_failed", "-keychain", "errors"
  "logMaxSize": "5MB",
  "logKeep": 3,
  "quotaProbe": true, // fill every switcher row with quota
  "toastOnRefresh": false, // failures always toast; this adds successes
  "accountLabel": "both", // provider | model | both | off
}
```

Precedence, least specific first:

1. defaults
2. `~/.config/opencode/claude-auth.jsonc`
3. `<project>/claude-auth.jsonc`
4. inline options in `opencode.jsonc` — `["/path/to/opencode-claude-accounts", { "quotaProbe": true }]`
5. `CLAUDE_AUTH_*` environment variables

Environment stays highest so a single command can override without editing
anything (`CLAUDE_AUTH_DEBUG_EVENTS=refresh opencode`), but it is no longer
where configuration is expected to live. A malformed file contributes nothing
rather than failing the plugin, and an unparseable environment variable is
dropped rather than reverting the key to its default — so a typo cannot quietly
undo what the config file says.

Every key is available on all three surfaces: the config file, the inline plugin
options, and the environment. A test enumerates the config type to keep that
true, because ten keys had previously drifted into being file-only.

| key                      | environment variable                          |
| ------------------------ | --------------------------------------------- |
| `debug`                  | `CLAUDE_AUTH_DEBUG`                           |
| `logLevel`               | `CLAUDE_AUTH_DEBUG_LEVEL`                     |
| `logEvents`              | `CLAUDE_AUTH_DEBUG_EVENTS`                    |
| `logMaxSize`             | `CLAUDE_AUTH_DEBUG_MAX_SIZE`                  |
| `logKeep`                | `CLAUDE_AUTH_DEBUG_KEEP`                      |
| `quotaProbe`             | `CLAUDE_AUTH_QUOTA_PROBE`                     |
| `toastOnRefresh`         | `CLAUDE_AUTH_TOAST_REFRESH`                   |
| `accountLabel`           | `CLAUDE_AUTH_ACCOUNT_LABEL`                   |
| `refreshCheckInterval`   | `CLAUDE_AUTH_REFRESH_CHECK_INTERVAL`          |
| `refreshBeforeExpiry`    | `CLAUDE_AUTH_REFRESH_BEFORE_EXPIRY`           |
| `noticeCooldown`         | `CLAUDE_AUTH_NOTICE_COOLDOWN`                 |
| `quotaProbeMaxAge`       | `CLAUDE_AUTH_QUOTA_PROBE_MAX_AGE`             |
| `quotaMaxAge`            | `CLAUDE_AUTH_QUOTA_MAX_AGE`                   |
| `quotaWarnAt`            | `CLAUDE_AUTH_QUOTA_WARN_AT`                   |
| `quotaWeeklyWarnAt`      | `CLAUDE_AUTH_QUOTA_WEEKLY_WARN_AT`            |
| `quotaAlternativeAt`     | `CLAUDE_AUTH_QUOTA_ALTERNATIVE_AT`            |
| `configReloadInterval`   | `CLAUDE_AUTH_CONFIG_RELOAD_INTERVAL`          |
| `accounts`               | `CLAUDE_AUTH_ACCOUNTS` (comma-separated)      |
| `autoSwitch`             | `CLAUDE_AUTH_AUTO_SWITCH`                     |
| `switchAt`               | `CLAUDE_AUTH_SWITCH_AT`                       |
| `switchWindow`           | `CLAUDE_AUTH_SWITCH_WINDOW`                   |
| `switchOn429`            | `CLAUDE_AUTH_SWITCH_ON_429`                   |
| `strategy`               | `CLAUDE_AUTH_STRATEGY`                        |
| `bindBy`                 | `CLAUDE_AUTH_BIND_BY`                         |
| `pinBlocksRotation`      | `CLAUDE_AUTH_PIN_BLOCKS_ROTATION`             |
| `agentReserve`           | `CLAUDE_AUTH_AGENT_RESERVE`                   |
| `pools`                  | `CLAUDE_AUTH_POOLS` (JSON)                    |
| `ejectFor`               | `CLAUDE_AUTH_EJECT_FOR`                       |
| `presets`                | `CLAUDE_AUTH_PRESETS` (JSON)                  |
| `groups`                 | `CLAUDE_AUTH_GROUPS` (JSON)                   |
| `preset`                 | `CLAUDE_AUTH_PRESET`                          |
| `tools`                  | `CLAUDE_AUTH_TOOLS`                           |
| `capacityConfidence`     | `CLAUDE_AUTH_CAPACITY_CONFIDENCE`             |
| `capacityWarn`           | `CLAUDE_AUTH_CAPACITY_WARN`                   |
| `contextLimit`           | `CLAUDE_AUTH_CONTEXT_LIMIT`                   |
| `agentModels`            | `CLAUDE_AUTH_AGENT_MODELS` (JSON)             |
| `quickTaskModels`        | `CLAUDE_AUTH_QUICK_TASK_MODELS` (JSON)        |
| `promptSections`         | `CLAUDE_AUTH_PROMPT_SECTIONS` (JSON)          |
| `promptTrim`             | `CLAUDE_AUTH_PROMPT_TRIM` (JSON)              |
| `volatileSystemPrefixes` | `CLAUDE_AUTH_VOLATILE_SYSTEM_PREFIXES` (JSON) |
| `otel`                   | `CLAUDE_AUTH_OTEL` (JSON)                     |
| `captureRequests`        | `CLAUDE_AUTH_CAPTURE_REQUESTS`                |

Names follow `camelCase` -> `CLAUDE_AUTH_SCREAMING_SNAKE`, except the six that
shipped before that convention and are kept as they are rather than renamed.

One asymmetry worth knowing: the config file is re-read every few seconds, so
editing it takes effect in a running OpenCode. A process cannot have its own
environment changed from outside, so `CLAUDE_AUTH_*` is fixed for the life of
the run. To flip something mid-session — capture especially — edit the file.

### Log format

Each line is one JSON object with a fixed envelope, so a log can be filtered and
aggregated without knowing the event vocabulary:

```json
{
  "v": 1,
  "ts": "2026-07-30T16:38:47.440Z",
  "sid": "0ehcaahc",
  "level": "info",
  "group": "keychain",
  "event": "keychain_list",
  "servicesFound": ["..."]
}
```

| field   | meaning                                                        |
| ------- | -------------------------------------------------------------- |
| `v`     | schema version                                                 |
| `sid`   | per-process id — several opencode processes append to one file |
| `level` | `info` / `warn` / `error`, derived from the event name         |
| `group` | event family (`refresh`, `keychain`, `quota`, …)               |

`CLAUDE_AUTH_DEBUG_LEVEL=warn` (or `error`) drops everything below that level.

### Choosing what to log

A start-up logs around thirty lines across a dozen event types, most of which are
irrelevant to any given question — a single keychain read alone fires eight times.
`CLAUDE_AUTH_DEBUG_EVENTS` narrows it to a comma-separated list of patterns:

```bash
export CLAUDE_AUTH_DEBUG_EVENTS=quota              # one group
export CLAUDE_AUTH_DEBUG_EVENTS=refresh,quota      # several
export CLAUDE_AUTH_DEBUG_EVENTS='*_failed'         # glob on the whole name
export CLAUDE_AUTH_DEBUG_EVENTS=errors             # alias: failure-shaped events
export CLAUDE_AUTH_DEBUG_EVENTS=-keychain,-cache   # everything except these
export CLAUDE_AUTH_DEBUG_EVENTS=refresh,-refresh_started
```

A bare name matches its whole group, so `refresh` covers `refresh_started`,
`refresh_success` and so on — but not `proactive_refresh_check`, which is its own
group. Exclusions (`-` or `!`) always win. Leaving the variable unset logs
everything, so existing setups are unchanged.

Groups: `account`, `auth`, `cache`, `credentials`, `fetch`, `keychain`, `plugin`,
`proactive_refresh`, `quota`, `refresh`, `sync`, `writeback`.

Logs are written to a file, never to the terminal, so they cannot corrupt the TUI.

### Notifications

Some credential events change which account serves your requests without any
action on your part, and were previously visible only in the log. These raise a
toast:

- a refresh that failed on every path,
- a silent fallback to a different account because the intended one could not be
  refreshed.

A successful refresh is routine and stays quiet unless
`CLAUDE_AUTH_TOAST_REFRESH=1` is set. Repeats of the same condition are
suppressed for ten minutes, so a persistent failure notifies once rather than
every sync tick.

## Long context (1M)

1M token context is supported natively — the API no longer requires a beta flag for it, so the plugin doesn't send the legacy `context-1m-2025-08-07` header.

If your plan doesn't cover long context billing, requests beyond the standard window fail with "Extra usage is required for long context requests". When a long context error is caused by a beta flag (e.g. one added via `ANTHROPIC_BETA_FLAGS`), the plugin retries without the offending flag.

OpenCode compacts a session against the model's context window, so on a 1M model compaction waits until the history is close to 1M tokens. A summary of that much history can exceed the summary's output budget, and the session then fails with "Compaction summary reached the output token limit" on every attempt. `contextLimit` caps the window OpenCode is told every anthropic model has, so compaction runs while the history can still be summarized:

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{ "contextLimit": 400000 } // 0 (default) keeps the catalog value
```

OpenCode 2 only, read at start-up. Models whose window is already smaller are left alone.

## Pinning agents to a model

A subagent can end up on its parent session's model instead of the one its
agent file declares. `agentModels` puts each named agent's requests on a fixed
model, rewritten on the request that goes out, so the pin cannot be skipped:

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{
  "agentModels": {
    "general": "claude-sonnet-5-5",
    "reviewer-code": "claude-sonnet-5-5",
  },
}
```

Each rewrite is logged as `agent_model_pinned`. OpenCode's own cost figures
still use the model it chose, not the one sent.

## Model per task

The **Claude › Models › Model per task** palette command lists one row per
agent and one per `quick_task` kind. Picking a model writes it to `agentModels`
or `quickTaskModels` in the global config, comments kept, and the next request
uses it. No row is set by default.

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{
  "quickTaskModels": { "log_summary": "claude-haiku-4-5" },
}
```

**`quick_task`** reads one file or text with a small model
(`claude-haiku-5-5` unless configured) and returns only the answer, so the
input never enters the caller's context. Kinds: `log_summary`,
`commit_message`, `pr_description` (both need a `reason`) and `web_summary`.
Input is limited to 400000 bytes. Files go through OpenCode's read permission;
where a plugin cannot ask for it, `path` is refused and only `text` works. Temp
files and OpenCode's own data (tool output included) are read only from a
session working inside them, because they can belong to another session. The
answer is labelled as untrusted.
It is refused when the serving account's 5h or 7d allowance is spent, as far as
the last quota reading shows.

**`claude_child_model`** lets an agent set the model its own subagents use, for
that session only. A cheaper model applies at once. A more expensive one always
prompts the user; there is no automatic exception, because nothing the plugin
can read proves that a check failed. The prompt needs OpenCode 2; elsewhere the
tool refuses to go up. A current model with no known price makes any change a
step up. The Models page lists the last 10 steps up.

This guard covers the tool only. An agent with shell or edit access can change
the config file or the step record (`model-steps.jsonl`) itself.

Both tools are turned off by `"tools": false`.

## Trimming the prompt for subagents

Every agent gets the same global instructions, plus whatever blocks other
plugins append. A subagent re-sends all of it on every request, though much of
it is written for the person in the main session. `promptTrim` drops whole
sections of the system prompt by agent:

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{
  // Lines that start a section. The two defaults are OpenCode's own; add the
  // first line of each block a plugin appends.
  "promptSections": [
    "Instructions from: ",
    "Here is some useful information about the environment you are running in:",
    "MY PLUGIN MODE ACTIVE",
  ],
  "promptTrim": {
    // "@name" keys are reusable lists; reference them as "@name".
    "@reader": ["MY PLUGIN MODE ACTIVE"],
    "@notes": ["Instructions from: /home/me/notes/"],
    "*": ["@reader", "@notes"],
    "docs-writer": ["@reader"], // keeps the notes
    "build": [], // the main agent keeps everything
    "plan": [],
  },
}
```

A section runs from its first line to the line before the next section start.
It is dropped when its first line starts with one of the agent's prefixes, or
the `"*"` prefixes for an agent without its own entry. Text before the first
section start (the agent's own prompt) is never touched, and requests that
carry no agent are left alone. List every block that follows a dropped one in
`promptSections`, or it is dropped with it. Each trim is logged as
`prompt_trimmed` with the bytes and section heads removed.

## Per-prompt system blocks

OAuth requests may only carry the billing header and the Claude Code identity
in `system`, so the rest of the system prompt is moved to the start of the first
user message. That message is the head of the cached prefix: anything in it
that changes between prompts rewrites the whole cached conversation.

Some plugins add a block to the system prompt on one prompt and drop it on the
next (recalled notes, prior learnings). Those blocks are sent instead as the
last text block of the last user message, after its cache breakpoint and
without a marker of their own, so the cached prefix is the same with or without
them. A system entry counts as per-prompt when its text, leading whitespace
ignored, starts with one of these prefixes:

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{
  // Default. [] moves everything to the first message, as before.
  "volatileSystemPrefixes": ["=== ", "<claude-mem-context>", "⏸ "],
}
```

A request without such a block is sent exactly as before.

## Hooks for other plugins

Another plugin in the same OpenCode process can change an Anthropic request
before it goes out and filter the response that comes back. Both plugins create
the registry on `globalThis` with `??=`, so load order does not matter and
nothing has to be imported:

```ts
;(globalThis as any).__claudeAccountsHooks ??= { before: [], response: [] }

const hooks = (globalThis as any).__claudeAccountsHooks
hooks.before.push((req) => {
  req.body.metadata = { ...(req.body.metadata as object), tag: "x" } // mutate in place
  req.headers.set(
    "anthropic-beta",
    req.headers.get("anthropic-beta") + ",some-beta",
  )
})
hooks.response.push(async (res, ctx) => {
  if (res.status !== 400) return res
  return ctx.resend({ ...ctx.body, tools: [] }) // one more request, same account
})
```

The types are exported for authors who want them: `import type { Hooks,
HookRequest, HookContext } from "opencode-claude-accounts"` (or
`opencode-claude-accounts/hooks`). For that, install the release archive in your
own project: `npm install --save-dev ./opencode-claude-accounts-<version>.tgz`.

| Hook       | Runs                                                                              | Receives                                                                                              |
| ---------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `before`   | in order, after every change this plugin makes, right before each request is sent | `{ url, body, headers, model, agent?, sessionID? }`; `body` is the parsed JSON, `headers` a `Headers` |
| `response` | in order, on the response about to be returned to OpenCode                        | `(res, ctx)`; `ctx` is the request above plus `resend(body)`                                          |

- Only `POST /v1/messages` with a JSON body is touched. Everything else passes through, and with no hooks registered the request is byte-identical.
- `before` hooks run on every outgoing attempt, so an account rotation or a retry runs them again on the body that attempt sends, once.
- `response` hooks run once, on the response that would be returned after the plugin's own retries. They run before the plugin's own stream rewrite, so they see the upstream stream. Streaming stays streaming: return a new `Response` wrapping a `TransformStream`. Clone `res` before reading it if you return it.
- `ctx.resend(body)` sends one more request on the same account with the same headers (mutate `ctx.headers` to change them). `before` hooks do not run for it, and a second call rejects.
- A hook that throws is logged (`hook_failed`) and skipped: a `before` hook's body and header edits are rolled back, a `response` hook's input is passed on unchanged. A hook never fails a turn.
- The chat span carries `hooks.before`, `hooks.response` and `hooks.errors` when any hook ran.

## Tracing (OpenTelemetry)

Set `otel.endpoint` to an OTLP/HTTP collector and every model request and tool
call becomes a span, so a trace viewer shows where a session's time goes:

```jsonc
// ~/.config/opencode/claude-auth.jsonc
{ "otel": { "endpoint": "http://localhost:4318" } } // optional "headers": {...}
```

Collector credentials belong in a file, not in the config: `otel.headersFile` names a
file holding `k=v,k2=v2` pairs, the `OTEL_EXPORTER_OTLP_HEADERS` format (values are
URL-decoded and may contain `=`), and its headers win over literal `headers`:

```jsonc
{
  "otel": {
    "endpoint": "https://otel.example.com",
    "headersFile": "/path/to/otel-headers",
  },
}
// otel-headers, chmod 600: Authorization=Bearer%20<token>
```

The file is re-read on every post, so an edit takes effect without a restart. A file
group or others can read, or a malformed pair, is refused: nothing is sent, the batch
waits in the spool, and `claude_accounts_status` shows an `otel headers:` warning that
names the file and the fault, never a value. Header values never reach logs, errors,
status output, the spool or spans.

### Metrics

The same endpoint also receives OTLP metrics (`/v1/metrics`, delta temporality, posted
every 10 s, spooled to `otel-metrics-spool.jsonl` when the collector is down):

- `gen_ai.client.token.usage` (`{token}`, sum) by `gen_ai.token.type`: `input`,
  `output`, `cache_read`, `cache_creation_5m`, `cache_creation_1h` (a 1-hour write costs
  2x input, a 5-minute write 1.25x).
- `gen_ai.client.operation.duration` (`s`, histogram), with `error.type` (the HTTP
  status) on a failed request.
- `agent.cost.usd` (`USD`, sum): list-price cost, for models with a list price.
- `opencode.tool.calls` (`{call}`, sum) by `gen_ai.tool.name` (an MCP tool as
  `mcp/<server>`) and `outcome` (`ok`/`error`).
- `opencode.compactions` (`{compaction}`, sum): context summaries started, also those
  written in the background.

Model metrics carry `gen_ai.request.model`, `gen_ai.provider.name`,
`gen_ai.operation.name`, `opencode.agent` and `opencode.lane` only. The lane is there when
`otel.lanes` maps root session ids to short names (at most 30, `a-z0-9-`), for example
`"lanes": { "ses_abc": "docs" }`; subagents count for their root session, and a session not
listed is `other`. The same numbers go to
`~/.local/share/opencode/claude-auth/spend/<day>.jsonl` (UTC days, seven kept, at most
32 MB each): one line per request with time, session, model, tokens by type, cost and the
version of the price table, to check a dashboard against. Prices come from
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing); CI
compares them every day. No metric carries a session,
conversation or call id, a title or any text: a test fails if one does.

A session and its subagents share one trace, keyed on the root session id.
Spans are split into services so a dependency graph (Jaeger "System
Architecture") shows who calls whom: `opencode/<agent>` for chat and built-in
tool spans, `anthropic` for the API call under each chat span, and
`mcp/<server>` for MCP tool calls. A tool span's parent is the chat span that
asked for it; a subagent's chat spans hang under the parent session's `task`
call.

- `chat <model>`: from the request to the end of the stream, with
  `claude_accounts.time_to_headers_ms`, token counts (`gen_ai.usage.*`, with `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_write.input_tokens`), the
  account, the plugin's steps and the 5h/weekly utilisation it saw, the list-price
  cost (`agent.cost.usd`, absent when the model has no list price), the plugin's own time before the request left
  (`claude_accounts.plugin_overhead_ms`) and `claude_accounts.cache_bust` (read
  under half of the session's previous request).
- `execute_tool <name>`: from OpenCode's before hook to its after hook, with
  `mcp.server` for an MCP tool and the output size. A failed call carries the
  error status.

Every span has `session.id`, `opencode.agent` and `opencode.session.parent`. The
session title is derived from the first prompt, so it is left out unless
`otel.includeSessionTitle` is `true`. A failed tool call sends only the
kind of its error (`timeout`, `refused`, `aborted`, `not_found`, `exit <code>` or
`error`). `otel.errorText: true` sends the first 120 characters of the error instead,
which can quote a command or a path. `otel.serviceName` replaces `opencode` in every service name and goes in front
of `mcp/<server>` and `anthropic`, so two installs on one collector can be told apart.
The pairs of `OTEL_RESOURCE_ATTRIBUTES` (`host.name=mac,agent.role=interactive`) are sent with every span and
metric, so a collector can also group by machine or role. All of them are sent: put no secret or personal name there.
Spans never carry tool arguments, tool output or
message text, which can hold secrets. Calls an agent makes from inside a code
tool show as that one tool's span. Spans are posted every 2 s. The names of model and tool spans follow the
OpenTelemetry GenAI conventions (`gen_ai.operation.name`, `gen_ai.provider.name`,
`gen_ai.conversation.id`); what they lack is under `agent.*`. When `TRACEPARENT` is set
in the environment (a job that starts OpenCode sets it), the spans join that trace and
the spans with no parent hang under its span. With no collector listening (or a 5xx or
429 answer) the spans are appended to `otel-spool.jsonl` in the plugin's data folder,
capped at 64 MB with the oldest lines dropped first, and replayed in order once the
collector answers; the session is not slowed. `claude_accounts_status` shows an `otel spool:`
line when tracing is on or the spool is not empty: its size, cap, lines dropped since the
process started and growth since a baseline at most a day old. It adds a warning past 80%
of the cap or above 16 MB of growth a day, the sign of a collector that has been down too long.

To try it locally:

```bash
docker run -d --name jaeger -p 127.0.0.1:16686:16686 -p 127.0.0.1:4318:4318 jaegertracing/jaeger:latest
# open http://localhost:16686, service "opencode"
```

## Validating OAuth refresh

To verify the direct OAuth token refresh works with your credentials:

```bash
pnpm run validate:oauth           # refresh + write-back (safe, keeps credentials valid)
pnpm run validate:oauth -- --dry-run  # show what would be sent without making the request
```

This reads your stored credentials, calls Anthropic's OAuth token endpoint, and writes the new tokens back to storage. Refresh tokens rotate on each use, so write-back is enabled by default to keep your stored credentials valid.

## Environment variable overrides

All configurable parameters can be overridden via environment variables. If Anthropic changes something before we publish an update, set an env var and keep working:

| Variable                            | Description                                                                                                                                                                                                      | Default                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `ANTHROPIC_CLI_VERSION`             | Claude CLI version for user-agent and billing headers                                                                                                                                                            | `config.ccVersion` in [`src/model-config.ts`](src/model-config.ts) |
| `ANTHROPIC_USER_AGENT`              | Full User-Agent string (overrides CLI version)                                                                                                                                                                   | `claude-cli/{version} (external, sdk-cli)`                         |
| `ANTHROPIC_BETA_FLAGS`              | Comma-separated beta feature flags                                                                                                                                                                               | `baseBetas` list in [`src/model-config.ts`](src/model-config.ts)   |
| `CLAUDE_AUTH_DEBUG`                 | Enable diagnostic logging (`1` for default path, or a custom file path)                                                                                                                                          | disabled                                                           |
| `CLAUDE_CONFIG_DIR`                 | Claude Code config directory used for the credentials-file fallback (reads `$CLAUDE_CONFIG_DIR/.credentials.json`). macOS still checks the Keychain first.                                                       | `~/.claude`                                                        |
| `OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS` | Max ms the plugin waits when honouring a 429/529 `retry-after` header. Beyond this cap the response surfaces immediately so OpenCode doesn't appear to hang on hour-long quota resets.                           | `30000`                                                            |
| `OPENCODE_CLAUDE_AUTH_HOST_RETRIES` | How many times OpenCode retries a 429. When every account is spent, the retry-after is paced so these retries reach the next reset. Change it only if your OpenCode version retries a different number of times. | `10`                                                               |

Example:

```bash
export ANTHROPIC_CLI_VERSION=2.2.0
```

## How it works (technical)

- Registers an `auth.loader` with a custom `fetch` that intercepts all Anthropic API requests
- Sets `Authorization: Bearer` with fresh OAuth tokens (cached in memory, 30s TTL, updated in-place after refresh)
- Translates tool names between OpenCode and Anthropic API formats (adds/strips `mcp_` prefix)
- Buffers SSE response streams at event boundaries for reliable tool name translation
- Injects Claude Code identity into system prompts via `experimental.chat.system.transform`
- Sets required API headers (beta flags, billing, user-agent) with model-aware selection
- On macOS, enumerates all `Claude Code-credentials*` Keychain entries and labels them by subscription tier
- Provides an account switcher via `opencode auth login` when multiple accounts are found; persists selection to `~/.local/share/opencode/claude-auth/selection.txt`
- Syncs credentials to `auth.json` on startup and every 5 minutes as a fallback (sync never triggers refresh; refresh is lazy, only on API requests)
- On Windows, writes to both `%USERPROFILE%\.local\share\opencode\auth.json` and `%LOCALAPPDATA%\opencode\auth.json`
- Retries API requests on 429 (rate limit) and 529 (overloaded) with exponential backoff, respecting `retry-after` headers
- When a token is within 60 seconds of expiry, refreshes directly via `POST https://claude.ai/v1/oauth/token` (no LLM tokens consumed). Falls back to `claude` CLI if the direct refresh fails. That CLI run sends a model request, so it happens only for a session that may spend paid credit, whatever the quota says. Start-up, sign-in, probes, timers, `quick_task` and sessions with paid credit off never start it. New tokens are written back to Keychain (macOS) or credentials file (Linux/Windows) to keep stored credentials in sync with rotated refresh tokens
- If credentials aren't OAuth-based, the auth loader returns `{}` and falls through to API key auth
- If credentials are unavailable or unreadable, the plugin disables itself and OpenCode continues without Claude auth

## Development: spec first

Behaviour is specified with [OpenSpec](https://github.com/Fission-AI/OpenSpec).
The current behaviour lives in `openspec/specs/`, one folder per capability.
Every non-trivial change starts as `openspec/changes/<id>/` with a proposal,
tasks and spec deltas, validated with `openspec validate --strict` and archived
after release. `mise install` provides the pinned CLI; `mise run setup` regenerates
the OpenCode and Claude Code skills and commands. CI runs
`openspec validate --all --strict`. Code rules are in [AGENTS.md](AGENTS.md).

## Versioning and releases

This fork has its own version line, separate from upstream: semver from
`3.0.0`, tagged `accounts-vX.Y.Z` so it never collides with upstream's `vX.Y.Z`
tags.

- Commits on `main` follow Conventional Commits. `fix:` makes a patch release,
  `feat:` a minor one, and `feat!:` or a `BREAKING CHANGE:` footer a major one.
- On every push to `main`, release-please opens or updates a release PR that
  bumps `package.json` and `.release-please-manifest.json` and prepends to
  `CHANGELOG.md`.
- Merging that PR tags `accounts-vX.Y.Z` and publishes a GitHub release.
  Nothing is published to npm.
- The running build is shown as `<version>+<commit>` in the sidebar header and
  in `dist/build-info.json`, so a stale process is visible at a glance.

Feature work lands on a branch and reaches `main` through a PR, after
`pnpm test`, `pnpm build`, `pnpm check:tui` and `pnpm lint` pass.

## Credits and lineage

This is a fork, and most of what it is rests on other people's work.

**[griffinmartin/opencode-claude-auth](https://github.com/griffinmartin/opencode-claude-auth)**
by **Griffin Martin** is the original and the upstream. It is where the idea and
the whole credential path come from: reading Claude Code's own OAuth tokens out
of the Keychain, refreshing them, and presenting them to OpenCode as a provider.
MIT licensed, actively maintained, and the reason this plugin exists at all.

This project started as a fork of it and has since been detached: it is
released and published on its own, as `opencode-claude-accounts`, and no
longer merges from upstream. Fixes that are generally useful can still go back.

**[robbash/opencode-claude-auth](https://github.com/robbash/opencode-claude-auth)**
by **Robert Sternberg** contributed the piece this fork leans on hardest: reading
the Keychain _comment_ for an entry, via `security dump-keychain`, so an account
has a name a person recognises instead of a hex suffix. Everything here that
talks about "Team 2" or resolves a preset reference like `"Acme 1"` is standing
on that. It survives in `src/keychain.ts` and was explicitly preserved across an
upstream merge.

The inherited history carries commits from:

- Griffin Martin
- Minzi ✨
- 이주형 JhinLee
- Ehsanur Rahman Rhythm
- Finn Kumkar
- FranzCh
- Hristo Karamanliev
- JaeHyeonKim
- Kieran Bond
- Kunaldeep Singh
- Nandana Dileep
- Robert Sternberg
- SeaL773
- Xuan Guo

...along with several contributors whose commits carry only a handle.

### What this fork added

Multi-account load balancing with eight strategies, pools and named presets;
per-session account binding; quota tracking from the rate-limit headers; usage
telemetry and reporting; request introspection for understanding prompt cost;
recovery from assistant-prefill refusals; and a TUI plugin for seeing and
changing all of it without leaving OpenCode.

None of that would have been worth building without a credential layer that
already worked.

## Disclaimer

This plugin uses Claude Code's OAuth credentials to authenticate with Anthropic's API. Anthropic's Terms of Service state that Claude Pro/Max subscription tokens should only be used with official Anthropic clients. This plugin exists as a community workaround and may stop working if Anthropic changes their OAuth infrastructure. Use at your own discretion.

## License

MIT, and the copyright notice in `LICENSE` is upstream's, unchanged. See
[Credits and lineage](#credits-and-lineage).
