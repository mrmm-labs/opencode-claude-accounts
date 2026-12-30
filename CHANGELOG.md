# Changelog

## Unreleased

Design decisions behind these changes are in [docs/adr](docs/adr/README.md); the engines and request flow are drawn in [docs/architecture.md](docs/architecture.md).

### Features

* account groups: a generic `groups` setting with stable ids and editable labels, usable in presets, shown as collapsible sidebar sections with combined usage, and editable from Manage accounts ([ADR 0002](docs/adr/0002-account-groups.md))
* when every account is spent, the 429 names the next account back and when, and retries are paced to reach that reset; the sidebar shows the same line ([ADR 0003](docs/adr/0003-spent-pool-retry-pacing.md))
* an account no preset names serves once the chosen preset is spent, before paid credit, with no restart; a refusal rescans the logins at once
* change an account's id from Manage accounts; presets, groups, limits and past usage follow
* `/cc-requests`: recent requests with the path each took through the request flow (account choice, rewrites, retries and recoveries), drill down per request
* cache-miss statistics overall, per account and per session in `claude_auth_status`, `/cc-cache` and the sidebar
* "Agent may use reserved quota" (`agentReserve`) in Settings
* `OPENCODE_CLAUDE_AUTH_HOST_RETRIES` to match a different OpenCode retry count

### Changes

* all plugin files now live in one folder, `~/.local/share/opencode/claude-auth/` (`usage.jsonl`, `quota.json`, `selection.txt`, ...); loose `claude-auth-*` files are moved there on first start

### Bug Fixes

* a pinned account outside the default preset serves from the next request; before, the preset won and the spent notice named the preset's accounts
* choosing another preset also moves running sessions bound to an account it does not name
* the OpenCode 2 loopback proxy now requires a secret made for each start, and refuses requests with an `Origin` header or a foreign `Host`; before, any local caller could use the Claude login through it
* when every account is spent, OpenCode retries the request again instead of failing it: the 429 carries `x-should-retry: true` and no longer includes the server's quota wording, which OpenCode treats as final ([ADR 0003](docs/adr/0003-spent-pool-retry-pacing.md))
* the sidebar, forecast and status read stale quota left under the old account key and showed a refused account as healthy ([ADR 0001](docs/adr/0001-stable-account-ids.md))
* least-used and the request share undercounted accounts with usage logged before the move to stable ids
* the preset editor showed a group name as an unresolved account
* the server and the TUI no longer drop each other's writes to shared state files ([ADR 0004](docs/adr/0004-cross-process-file-locks.md))
* context editing only on Messages calls; a 400 switches it off only when it names the feature; retries keep an earlier prefill fix; stale length headers dropped ([ADR 0005](docs/adr/0005-request-body-rewrites.md))
* cache TTL telemetry records 1h only when a marker carried it
* request captures are written owner-only
* tests no longer write to the real reserve and credit-denial files

### Performance

* the request body is parsed once instead of three or four times, request capture included
* quota and reserve files are re-read only when they change; the usage index refresh went from about 10 ms to 0.3 ms
* account profiles are fetched in parallel at start-up

## [5.7.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.6.0...v5.7.0) (2026-12-30)


### Features

* **otel:** send the attributes of OTEL_RESOURCE_ATTRIBUTES ([#88](https://github.com/mrmm-labs/opencode-claude-accounts/issues/88)) ([56803df](https://github.com/mrmm-labs/opencode-claude-accounts/commit/56803dfa476c1ed677e49f0fecd1baa89aaafd0c))

## [5.6.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.5.1...v5.6.0) (2026-12-28)

### What changes for you

* A stronger model always asks. When an agent wants a more expensive model for its subagents you get a prompt, with no automatic exception. The prompt needs OpenCode 2; elsewhere the step up is refused.
* A login whose free renewal fails may need you to run `claude`. The billable Claude CLI renewal now runs only for a session that may spend paid credit. Start-up, sign-in, timers, probes, `quick_task` and sessions with paid credit off never start it; the account shows "login expired".
* An account can stay blocked up to 15 minutes after it has reset, when its last reading said "full" without naming a reset time.


### Features

* **credentials:** use a mounted token file as the only account ([#76](https://github.com/mrmm-labs/opencode-claude-accounts/issues/76)) ([04e700b](https://github.com/mrmm-labs/opencode-claude-accounts/commit/04e700bd8da642bc49ccef15d3ce5ad3eeee5681))
* **models:** model per task, quick_task, and asking before going up ([#83](https://github.com/mrmm-labs/opencode-claude-accounts/issues/83)) ([d88b910](https://github.com/mrmm-labs/opencode-claude-accounts/commit/d88b91026f5d160e1061fba6843b3850525b165b))
* **otel:** service name and error kind only as settings ([#77](https://github.com/mrmm-labs/opencode-claude-accounts/issues/77)) ([c1093a2](https://github.com/mrmm-labs/opencode-claude-accounts/commit/c1093a25ccdcc59931b3f9f0d6c1e9ab24686ca2))


### Bug Fixes

* close five paid-credit gaps in renewal, readings and refusals ([#87](https://github.com/mrmm-labs/opencode-claude-accounts/issues/87)) ([a3f919b](https://github.com/mrmm-labs/opencode-claude-accounts/commit/a3f919b7635a0879ea8ed44284ab042cda812baf))
* **otel:** send no error text from a failed tool call by default ([#82](https://github.com/mrmm-labs/opencode-claude-accounts/issues/82)) ([07ae0f9](https://github.com/mrmm-labs/opencode-claude-accounts/commit/07ae0f94229d6988e182276770c43775cf530455))
* retry on the account the request went out on ([#84](https://github.com/mrmm-labs/opencode-claude-accounts/issues/84)) ([31a9cd4](https://github.com/mrmm-labs/opencode-claude-accounts/commit/31a9cd4f86f81a0ffed5844851d9ef72dcdbf2f7))
* send nothing when paid credit is off and no account has allowance left ([#85](https://github.com/mrmm-labs/opencode-claude-accounts/issues/85)) ([5cf0ed8](https://github.com/mrmm-labs/opencode-claude-accounts/commit/5cf0ed894a7f0e04d08f64bb26fb96e46731bc1a))

## [5.5.1](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.5.0...v5.5.1) (2026-12-28)


### Bug Fixes

* obey a pinned account at once and serve from new logins ([#78](https://github.com/mrmm-labs/opencode-claude-accounts/issues/78)) ([eb53561](https://github.com/mrmm-labs/opencode-claude-accounts/commit/eb535619233f0063bbc9b81a5e31f635bdffc5cc))

## [5.5.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.4.0...v5.5.0) (2026-12-27)


### Features

* record spend per request, check prices against the source, count compactions ([#74](https://github.com/mrmm-labs/opencode-claude-accounts/issues/74)) ([7fe3d18](https://github.com/mrmm-labs/opencode-claude-accounts/commit/7fe3d1895b485ee2f6786dcfe87adf10b640ebc2))

## [5.4.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.3.0...v5.4.0) (2026-12-26)


### Features

* door mode for jobs that must not see a login ([#69](https://github.com/mrmm-labs/opencode-claude-accounts/issues/69)) ([e35b5b8](https://github.com/mrmm-labs/opencode-claude-accounts/commit/e35b5b8fea079a92a966846534e98538b3c0d1d1))
* **door:** run for a fixed time without renewing a login ([#70](https://github.com/mrmm-labs/opencode-claude-accounts/issues/70)) ([fc61358](https://github.com/mrmm-labs/opencode-claude-accounts/commit/fc613580dd2132b0c74d32dea62eb1f50168c86a))
* **otel:** headersFile, OTLP metrics, session title off by default ([#61](https://github.com/mrmm-labs/opencode-claude-accounts/issues/61)) ([699102f](https://github.com/mrmm-labs/opencode-claude-accounts/commit/699102f2db6c3694ba72929d5b065fb7e49a3d94))
* **v2:** offer web search through the balanced accounts ([#73](https://github.com/mrmm-labs/opencode-claude-accounts/issues/73)) ([4dc5fea](https://github.com/mrmm-labs/opencode-claude-accounts/commit/4dc5feaef2dc02a56ec41d42065853dd2133e308))


### Bug Fixes

* **door:** refuse media given by link unless a booking covers the call ([#71](https://github.com/mrmm-labs/opencode-claude-accounts/issues/71)) ([7fc62e8](https://github.com/mrmm-labs/opencode-claude-accounts/commit/7fc62e88d6f3a7c5ce38b3f58751be8ae4ceff9e))
* **door:** refuse to start on another Node than 22 ([#72](https://github.com/mrmm-labs/opencode-claude-accounts/issues/72)) ([ebad2f1](https://github.com/mrmm-labs/opencode-claude-accounts/commit/ebad2f1b84c498f09d806c691322689a0dcb4e26))
* keep the effort parameter for Haiku 5.5 ([#65](https://github.com/mrmm-labs/opencode-claude-accounts/issues/65)) ([7fff60d](https://github.com/mrmm-labs/opencode-claude-accounts/commit/7fff60d91faf658b58f2c8bdb254b82706e18085))
* **otel:** send bucket counts with the duration histogram ([#63](https://github.com/mrmm-labs/opencode-claude-accounts/issues/63)) ([506cf5f](https://github.com/mrmm-labs/opencode-claude-accounts/commit/506cf5ffcc7b95a0ede37793a957821623b33a2a))
* price each Claude model version at its current list price ([#64](https://github.com/mrmm-labs/opencode-claude-accounts/issues/64)) ([448df7f](https://github.com/mrmm-labs/opencode-claude-accounts/commit/448df7fa2beca6bd7609eb936e8d509ecf5e98d5))
* require a per-start secret on the OpenCode 2 loopback proxy ([#67](https://github.com/mrmm-labs/opencode-claude-accounts/issues/67)) ([25efe25](https://github.com/mrmm-labs/opencode-claude-accounts/commit/25efe25dc39e5398a9848d3e26d8fa6b9ebfeda7))
* retry a timed out Keychain read instead of starting without credentials ([#66](https://github.com/mrmm-labs/opencode-claude-accounts/issues/66)) ([1f8c47b](https://github.com/mrmm-labs/opencode-claude-accounts/commit/1f8c47b63104b2426af5d6af3ad7d58159c70175))

## [5.3.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.2.0...v5.3.0) (2026-12-23)


### Features

* **capacity:** burn and subagent capacity tools for dispatchers ([#50](https://github.com/mrmm-labs/opencode-claude-accounts/issues/50)) ([4067d35](https://github.com/mrmm-labs/opencode-claude-accounts/commit/4067d35ec968d0f7b404256f83541d688d4b1be1))
* **capacity:** project the 7d window in burn and capacity ([#55](https://github.com/mrmm-labs/opencode-claude-accounts/issues/55)) ([c8e2eea](https://github.com/mrmm-labs/opencode-claude-accounts/commit/c8e2eeaeaf1d7ff964e9523b155954ebd372b94e))
* **otel:** GenAI span names, TRACEPARENT and a disk spool ([#57](https://github.com/mrmm-labs/opencode-claude-accounts/issues/57)) ([61e1311](https://github.com/mrmm-labs/opencode-claude-accounts/commit/61e1311eb62e2e3501fcbd3aa053ed02a949347c))
* **otel:** show the span spool in claude_accounts_status ([#58](https://github.com/mrmm-labs/opencode-claude-accounts/issues/58)) ([387314b](https://github.com/mrmm-labs/opencode-claude-accounts/commit/387314b49df2cfc926d65ac81a4aa0b603277351))
* **tui:** burn KPI section, today's spend against the same hours of the last 7 days ([#47](https://github.com/mrmm-labs/opencode-claude-accounts/issues/47)) ([ecde672](https://github.com/mrmm-labs/opencode-claude-accounts/commit/ecde672c07e811d9c786a59793795c3c5fcc8040))


### Bug Fixes

* **balance:** recover a re-login and never bind on a reset window ([#56](https://github.com/mrmm-labs/opencode-claude-accounts/issues/56)) ([319e37c](https://github.com/mrmm-labs/opencode-claude-accounts/commit/319e37c74dbfde11b46a34f864ec4ce47981517d))
* **balance:** take over an unreadable lock once it is stale ([#53](https://github.com/mrmm-labs/opencode-claude-accounts/issues/53)) ([662af88](https://github.com/mrmm-labs/opencode-claude-accounts/commit/662af884dbb075127752cdf745a9b84ca49f7b52))
* treat pending-approvals banner as volatile system text ([#52](https://github.com/mrmm-labs/opencode-claude-accounts/issues/52)) ([666a872](https://github.com/mrmm-labs/opencode-claude-accounts/commit/666a872df8ff736c41cf4d32cc286d1ddb2c5197))

## [5.2.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.1.1...v5.2.0) (2026-12-01)


### Features

* **tui:** show login expired instead of stale quota for dead accounts ([#45](https://github.com/mrmm-labs/opencode-claude-accounts/issues/45)) ([52ebc1a](https://github.com/mrmm-labs/opencode-claude-accounts/commit/52ebc1a0e8202e67643a213b4b91a0bcc4193214))

## [5.1.1](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.1.0...v5.1.1) (2026-11-30)


### Bug Fixes

* credit borrowed credentials to the account that owns them ([#43](https://github.com/mrmm-labs/opencode-claude-accounts/issues/43)) ([0558ccb](https://github.com/mrmm-labs/opencode-claude-accounts/commit/0558ccb76515744b349b4dd15e31594b7bc69060))

## [5.1.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v5.0.0...v5.1.0) (2026-11-24)


### Features

* **tui:** name the serving group and account in the prompt chip ([#41](https://github.com/mrmm-labs/opencode-claude-accounts/issues/41)) ([bb379d3](https://github.com/mrmm-labs/opencode-claude-accounts/commit/bb379d3ca6f526755b7ef243c091175c7c70866c))

## [5.0.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v4.0.0...v5.0.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* /claude is removed, with no alias. Use /cc-<sub> or /cc <sub>. Renamed in 4.0: /cc-account is now /cc-switch, /tokens is /cc-tokens, /optimize is /cc-optimize.

### Features

* bring back /cc and add a /cc-&lt;sub&gt; slash entry per sub-command ([#38](https://github.com/mrmm-labs/opencode-claude-accounts/issues/38)) ([ede63fc](https://github.com/mrmm-labs/opencode-claude-accounts/commit/ede63fcb103915a32efc022a5001a50852cc923d))

## [4.0.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.3.0...v4.0.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* /cc-account, /cc-accounts, /cc-presets, /cc-stats, /cc-cache, /cc-debug, /cc-requests, /cc-config, /tokens and /optimize are removed. Use /claude switch, accounts, presets, stats, cache, debug, requests, config, tokens and optimize. Palette entries and keybinds are unchanged.

### Features

* replace the /cc-* slash commands with one /claude command ([#36](https://github.com/mrmm-labs/opencode-claude-accounts/issues/36)) ([d53e70d](https://github.com/mrmm-labs/opencode-claude-accounts/commit/d53e70ddfb96fd3a2f0da07898536822dedfe603))

## [3.3.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.2.0...v3.3.0) (2026-11-20)


### Features

* **tui:** lay out the Optimize sidebar section with hanging indents and grouped buttons ([#34](https://github.com/mrmm-labs/opencode-claude-accounts/issues/34)) ([97556fb](https://github.com/mrmm-labs/opencode-claude-accounts/commit/97556fbd219de5b4536de276864b0f3fb1aa2ab5))

## [3.2.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.1.4...v3.2.0) (2026-11-19)


### Features

* classify cache misses as tools-changed, injection-toggle or compaction from captured request shapes ([947b0f7](https://github.com/mrmm-labs/opencode-claude-accounts/commit/947b0f7123c97cbf55111323c7eb84ea876c67e4))


### Bug Fixes

* keep per-prompt system blocks out of the cached prefix ([947b0f7](https://github.com/mrmm-labs/opencode-claude-accounts/commit/947b0f7123c97cbf55111323c7eb84ea876c67e4))

## [3.1.4](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.1.3...v3.1.4) (2026-11-18)


### Bug Fixes

* **tui:** run the 7-day store scan in a worker thread ([#29](https://github.com/mrmm-labs/opencode-claude-accounts/issues/29)) ([495b985](https://github.com/mrmm-labs/opencode-claude-accounts/commit/495b98590e096811de9b8384c71cef6eaab9f85c))

## [3.1.3](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.1.2...v3.1.3) (2026-11-18)


### Bug Fixes

* the switcher prompt list reads the cached account list ([#27](https://github.com/mrmm-labs/opencode-claude-accounts/issues/27)) ([b8d9ede](https://github.com/mrmm-labs/opencode-claude-accounts/commit/b8d9edec74253724d63b56d855978dbf655a9f9b))

## [3.1.2](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.1.1...v3.1.2) (2026-11-18)


### Bug Fixes

* rescan the Keychain list at most every 5 minutes ([#25](https://github.com/mrmm-labs/opencode-claude-accounts/issues/25)) ([96ef569](https://github.com/mrmm-labs/opencode-claude-accounts/commit/96ef56945e2f10f671bf211f7dc3eb766e3ee3c0))

## [3.1.1](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.1.0...v3.1.1) (2026-11-18)


### Bug Fixes

* share the Keychain scan across plugin copies in one process ([#23](https://github.com/mrmm-labs/opencode-claude-accounts/issues/23)) ([f962be4](https://github.com/mrmm-labs/opencode-claude-accounts/commit/f962be4532e9276f8841ff62bc4d6084354d1287))

## [3.1.0](https://github.com/mrmm-labs/opencode-claude-accounts/compare/v3.0.0...v3.1.0) (2026-11-18)


### Features

* agentModels pins each agent to a model on the wire ([#14](https://github.com/mrmm-labs/opencode-claude-accounts/issues/14)) ([b5b52b1](https://github.com/mrmm-labs/opencode-claude-accounts/commit/b5b52b19b7f51434938e32dcc1b03616a19ae857))
* OpenTelemetry spans for model requests and tool calls ([#16](https://github.com/mrmm-labs/opencode-claude-accounts/issues/16)) ([32e5eac](https://github.com/mrmm-labs/opencode-claude-accounts/commit/32e5eac052c5bae41662fdc97cd9c44e3374435a))
* promptTrim per agent and an expiring strategy ([#15](https://github.com/mrmm-labs/opencode-claude-accounts/issues/15)) ([7b1e2b1](https://github.com/mrmm-labs/opencode-claude-accounts/commit/7b1e2b10b88458ed423a74173866055a598671e0))
* request and response hooks for other plugins ([#21](https://github.com/mrmm-labs/opencode-claude-accounts/issues/21)) ([388fd1e](https://github.com/mrmm-labs/opencode-claude-accounts/commit/388fd1ea244e5d5da384b7c25507dcd68ff725e0))
* split spans into services with parent links, cost and cache-bust labels ([#20](https://github.com/mrmm-labs/opencode-claude-accounts/issues/20)) ([884151d](https://github.com/mrmm-labs/opencode-claude-accounts/commit/884151df1163050dadc3c8c093d48b829ba15c3d))


### Bug Fixes

* keep a session on its account across a restart ([#19](https://github.com/mrmm-labs/opencode-claude-accounts/issues/19)) ([27f95c0](https://github.com/mrmm-labs/opencode-claude-accounts/commit/27f95c0eed7e1ed3e890ea6bc3ce31324134fd1f))
* rescan the Keychain at most every 30 s instead of on every account-list read ([#22](https://github.com/mrmm-labs/opencode-claude-accounts/issues/22)) ([e0768b2](https://github.com/mrmm-labs/opencode-claude-accounts/commit/e0768b22874c27302b49060cb1725da843795968))
* send queued spans before a short run exits ([#17](https://github.com/mrmm-labs/opencode-claude-accounts/issues/17)) ([9a17852](https://github.com/mrmm-labs/opencode-claude-accounts/commit/9a178525527b9756eb91bb366572239b72c054a9))
* **tui:** cap account names so the gauges stay in the sidebar ([8fd1316](https://github.com/mrmm-labs/opencode-claude-accounts/commit/8fd13167df7b6a5619e61014f19ea886ddfb5919))
* **tui:** start each countdown at its gauge's column ([#10](https://github.com/mrmm-labs/opencode-claude-accounts/issues/10)) ([7f5d137](https://github.com/mrmm-labs/opencode-claude-accounts/commit/7f5d137e09dd9d96d9f96bfdce789a869ec1e98b))
* **tui:** tree layout that fits the sidebar ([34ebf0c](https://github.com/mrmm-labs/opencode-claude-accounts/commit/34ebf0c20c37c6fe9850d65c8df0cd1d44d21f42))


### Performance Improvements

* faster sidebar refresh, one probe per account across processes ([#7](https://github.com/mrmm-labs/opencode-claude-accounts/issues/7)) ([3853981](https://github.com/mrmm-labs/opencode-claude-accounts/commit/3853981fe90d329fbe0841c7b7b918079e908f9f))

## [3.0.0](https://github.com/mrmm/opencode-claude-accounts/compare/v2.1.4...v3.0.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* the claude_auth_* tool names are gone. Update agent prompts and permission rules that name them.

### Features

* rename the agent tools to claude_accounts_* ([d3e6497](https://github.com/mrmm/opencode-claude-accounts/commit/d3e6497393b169b8eced1e1a68232d037a9c5149))
* show plan, server severity, per-model caps and extra usage ([be20b97](https://github.com/mrmm/opencode-claude-accounts/commit/be20b970d1380b8ed2b98d1ab1c4d698a10a6061))
* **tui:** reset countdown on every sidebar window, kept to one line ([5159d48](https://github.com/mrmm/opencode-claude-accounts/commit/5159d4829d29d16897ff50d377640e7ea8de5be3))


### Bug Fixes

* **forecast:** drain outside use once and pace windows from the gauge ([55200a3](https://github.com/mrmm/opencode-claude-accounts/commit/55200a3ade15f2a6364d00b7faf8cd0b25d3083b))
* **identity:** read the profile's email, keep the plan and refresh daily ([f481922](https://github.com/mrmm/opencode-claude-accounts/commit/f481922c496be6ea772f5a480d7f3c972ba7234d))

## [2.1.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.1.3...v2.1.4) (2026-07-26)


### Bug Fixes

* proactive OAuth token refresh before session expiry ([#238](https://github.com/griffinmartin/opencode-claude-auth/issues/238)) ([ed1d735](https://github.com/griffinmartin/opencode-claude-auth/commit/ed1d7357b62eb9e50461ef3e6b6f447bbc68fd71))

## [2.1.3](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.1.2...v2.1.3) (2026-07-25)


### Bug Fixes

* honor `CLAUDE_CONFIG_DIR` ([#239](https://github.com/griffinmartin/opencode-claude-auth/issues/239)) ([65e1bb3](https://github.com/griffinmartin/opencode-claude-auth/commit/65e1bb367bd92bbae57e74d6c4d8db0ae91d688f))

## [2.1.2](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.1.1...v2.1.2) (2026-07-25)


### Bug Fixes

* update credential handling to prioritize primary service for token refresh ([#99](https://github.com/griffinmartin/opencode-claude-auth/issues/99)) ([9dd33d6](https://github.com/griffinmartin/opencode-claude-auth/commit/9dd33d69cca6de9e09284e99334b7edfb3686a3c))

## [2.1.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.1.0...v2.1.1) (2026-07-25)


### Bug Fixes

* enforce tool_result adjacency in repairToolPairs ([#250](https://github.com/griffinmartin/opencode-claude-auth/issues/250)) ([d056c7c](https://github.com/griffinmartin/opencode-claude-auth/commit/d056c7c9d8e34ebb421022005cf16f268b383281))
* recover after external OAuth credential rotation ([#252](https://github.com/griffinmartin/opencode-claude-auth/issues/252)) ([0242e85](https://github.com/griffinmartin/opencode-claude-auth/commit/0242e858ae45aaea0cae55f00a42287b3e501ea5))

## [2.1.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.0.1...v2.1.0) (2026-07-25)


### Features

* update model config for Claude CLI 2.1.217, fix 401 credential refresh, repo hygiene ([#248](https://github.com/griffinmartin/opencode-claude-auth/issues/248)) ([ab54ebb](https://github.com/griffinmartin/opencode-claude-auth/commit/ab54ebb85d6812c04c7f2809840dd525f2638058))

## [2.0.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v2.0.0...v2.0.1) (2026-07-25)


### Bug Fixes

* keep API errors out of terminal UI ([#244](https://github.com/griffinmartin/opencode-claude-auth/issues/244)) ([baf1ffd](https://github.com/griffinmartin/opencode-claude-auth/commit/baf1ffd0b10ebdb5b5bc03464b93def1219de671))
* normalize fractional credential expiry timestamps ([#246](https://github.com/griffinmartin/opencode-claude-auth/issues/246)) ([686a543](https://github.com/griffinmartin/opencode-claude-auth/commit/686a54395d23388c7c0193d112d4ca973034bbed))

## [2.0.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.5.4...v2.0.0) (2026-07-08)


### ⚠ BREAKING CHANGES

* remove 1M context opt-in feature ([#240](https://github.com/griffinmartin/opencode-claude-auth/issues/240))

### Features

* remove 1M context opt-in feature ([#240](https://github.com/griffinmartin/opencode-claude-auth/issues/240)) ([88b0f79](https://github.com/griffinmartin/opencode-claude-auth/commit/88b0f793b84b08e60558c42bea8b3d142a70d9d9))

## [1.5.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.5.3...v1.5.4) (2026-05-15)


### Bug Fixes

* reload .credentials.json on cache miss to detect external updates ([#220](https://github.com/griffinmartin/opencode-claude-auth/issues/220)) ([6ff5dc7](https://github.com/griffinmartin/opencode-claude-auth/commit/6ff5dc76536cd0fbc5dd1b1a456cba968e642787))

## [1.5.3](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.5.2...v1.5.3) (2026-04-30)


### Bug Fixes

* increase max buffer for reading keychain dump ([#201](https://github.com/griffinmartin/opencode-claude-auth/issues/201)) ([2f97161](https://github.com/griffinmartin/opencode-claude-auth/commit/2f97161d36810ee0d9c7be6de95c66bf844eee2f))

## [1.5.2](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.5.1...v1.5.2) (2026-04-30)


### Bug Fixes

* detect out-of-extra-usage error and cap retry-after delay ([#211](https://github.com/griffinmartin/opencode-claude-auth/issues/211)) ([88a114e](https://github.com/griffinmartin/opencode-claude-auth/commit/88a114efd273d3f32908a31494363adce30cd9de))

## [1.5.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.5.0...v1.5.1) (2026-04-30)


### Bug Fixes

* restore Claude subscription auth parity for Claude Code 2.1.112 ([#207](https://github.com/griffinmartin/opencode-claude-auth/issues/207)) ([572f94c](https://github.com/griffinmartin/opencode-claude-auth/commit/572f94c3869eb2d17c87f2d6f6f8e87d05b21af5))

## [1.5.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.10...v1.5.0) (2026-04-16)


### Features

* add Claude Opus 4.7 model support ([#203](https://github.com/griffinmartin/opencode-claude-auth/issues/203)) ([cc96338](https://github.com/griffinmartin/opencode-claude-auth/commit/cc963387b7a6d95c9dbdd1782c2e594b5aa3d6ba))

## [1.4.10](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.9...v1.4.10) (2026-04-14)


### Bug Fixes

* PascalCase tool names after mcp_ prefix to match Claude Code convention ([#191](https://github.com/griffinmartin/opencode-claude-auth/issues/191)) ([9121ca4](https://github.com/griffinmartin/opencode-claude-auth/commit/9121ca47a5e9757e041aea240a29c10e4dfabf95))

## [1.4.9](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.8...v1.4.9) (2026-04-08)


### Bug Fixes

* re-trigger npm publish after failed v1.4.8 release ([#150](https://github.com/griffinmartin/opencode-claude-auth/issues/150)) ([5412711](https://github.com/griffinmartin/opencode-claude-auth/commit/5412711bca7e5596c3784573d249d4db53ef9427))

## [1.4.8](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.7...v1.4.8) (2026-04-08)


### Bug Fixes

* relocate system prompt to user message to avoid OAuth 400 rejection ([#148](https://github.com/griffinmartin/opencode-claude-auth/issues/148)) ([bb6320c](https://github.com/griffinmartin/opencode-claude-auth/commit/bb6320cbe9c985a89258bf2ca1e027f2be7cd923))

## [1.4.7](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.6...v1.4.7) (2026-04-05)


### Bug Fixes

* repair orphaned tool_use/tool_result pairs before API request ([#136](https://github.com/griffinmartin/opencode-claude-auth/issues/136)) ([ceaf742](https://github.com/griffinmartin/opencode-claude-auth/commit/ceaf742c6249a898fcf5617383e6c1a6a71770e5)), closes [#133](https://github.com/griffinmartin/opencode-claude-auth/issues/133)

## [1.4.6](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.5...v1.4.6) (2026-04-04)


### Bug Fixes

* avoid duplicating cache_control when splitting identity system entry ([#131](https://github.com/griffinmartin/opencode-claude-auth/issues/131)) ([adcfd61](https://github.com/griffinmartin/opencode-claude-auth/commit/adcfd61b62401b82bc65bd34b7b2276ebd89ae2f))

## [1.4.5](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.4...v1.4.5) (2026-04-04)


### Bug Fixes

* strip effort parameter from request body for haiku models ([#126](https://github.com/griffinmartin/opencode-claude-auth/issues/126)) ([d163938](https://github.com/griffinmartin/opencode-claude-auth/commit/d1639387ca35391c6516f79d7121dad33544f69b))
* use Object.keys guard for thinking cleanup instead of budget_tokens sentinel ([#129](https://github.com/griffinmartin/opencode-claude-auth/issues/129)) ([174875a](https://github.com/griffinmartin/opencode-claude-auth/commit/174875acbad15b9ea6fc37fdb37872516664ef2d))

## [1.4.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.3...v1.4.4) (2026-04-03)


### Bug Fixes

* exclude interleaved-thinking beta for haiku models ([#120](https://github.com/griffinmartin/opencode-claude-auth/issues/120)) ([de5d806](https://github.com/griffinmartin/opencode-claude-auth/commit/de5d806b995a31d5840c11a0cac1198e08eafbea))

## [1.4.3](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.2...v1.4.3) (2026-04-03)


### Bug Fixes

* compute CCH signing for billing header, fix system prompt splitting ([#116](https://github.com/griffinmartin/opencode-claude-auth/issues/116)) ([f2e101a](https://github.com/griffinmartin/opencode-claude-auth/commit/f2e101ae241388d3e2e1fd747230d6ce73d34b75))

## [1.4.2](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.1...v1.4.2) (2026-03-31)


### Bug Fixes

* add missing API request headers for parity with Claude Code ([#109](https://github.com/griffinmartin/opencode-claude-auth/issues/109)) ([5d6455d](https://github.com/griffinmartin/opencode-claude-auth/commit/5d6455da3c41e40f16c65e7378eb31d500da27b7))

## [1.4.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.4.0...v1.4.1) (2026-03-31)


### Bug Fixes

* register transform hook even when no OAuth accounts exist ([#111](https://github.com/griffinmartin/opencode-claude-auth/issues/111)) ([ac8b780](https://github.com/griffinmartin/opencode-claude-auth/commit/ac8b7808183561b6c7b9fde8bcdb1b930b9993bb))

## [1.4.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.5...v1.4.0) (2026-03-31)


### Features

* config file alternative for 1M context setting ([#90](https://github.com/griffinmartin/opencode-claude-auth/issues/90)) ([d27382f](https://github.com/griffinmartin/opencode-claude-auth/commit/d27382f59b17b172b6c33831e585a25e21ab943f))

## [1.3.5](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.4...v1.3.5) (2026-03-31)


### Bug Fixes

* eliminate idle token consumption via direct OAuth refresh ([#104](https://github.com/griffinmartin/opencode-claude-auth/issues/104)) ([e7483d7](https://github.com/griffinmartin/opencode-claude-auth/commit/e7483d7108d1d00f4bccc11d540fb375d7361d5f))

## [1.3.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.3...v1.3.4) (2026-03-30)


### Bug Fixes

* add exports["./server"] for opencode 1.3.8 plugin loader compatibility ([#102](https://github.com/griffinmartin/opencode-claude-auth/issues/102)) ([efecefd](https://github.com/griffinmartin/opencode-claude-auth/commit/efecefda9fd7d63b8c42466a6277fc03b0057faa))

## [1.3.3](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.2...v1.3.3) (2026-03-27)


### Bug Fixes

* run CLI token refresh in tmpdir instead of inheriting cwd ([#96](https://github.com/griffinmartin/opencode-claude-auth/issues/96)) ([7db98a1](https://github.com/griffinmartin/opencode-claude-auth/commit/7db98a1e36fd8ffd775e14c2bd6c4f76c7a141b8))

## [1.3.2](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.1...v1.3.2) (2026-03-26)


### Bug Fixes

* add logging to refresh failure path for diagnostics ([#94](https://github.com/griffinmartin/opencode-claude-auth/issues/94)) ([5d80a59](https://github.com/griffinmartin/opencode-claude-auth/commit/5d80a59be04fb385941f7c20349746b69b7a2393))

## [1.3.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.3.0...v1.3.1) (2026-03-25)


### Bug Fixes

* add debug logger for auth flow diagnostics ([#84](https://github.com/griffinmartin/opencode-claude-auth/issues/84)) ([#85](https://github.com/griffinmartin/opencode-claude-auth/issues/85)) ([0fc246a](https://github.com/griffinmartin/opencode-claude-auth/commit/0fc246a4362f642c5f0be59b31d3b9430c0d1869))

## [1.3.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.2.0...v1.3.0) (2026-03-24)


### Features

* model config refactor and Claude CLI intercept script ([#78](https://github.com/griffinmartin/opencode-claude-auth/issues/78)) ([89f23fe](https://github.com/griffinmartin/opencode-claude-auth/commit/89f23fec38810e4839cfb576d94f21da1330886d))

## [1.2.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.1.1...v1.2.0) (2026-03-24)


### Features

* macOS support multiple Claude Code accounts from keychain ([#63](https://github.com/griffinmartin/opencode-claude-auth/issues/63)) ([4594b36](https://github.com/griffinmartin/opencode-claude-auth/commit/4594b36f2c732d6a27ccd798112019ea4bc748b8))

## [1.1.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.1.0...v1.1.1) (2026-03-23)


### Bug Fixes

* exclude CHANGELOG.md from oxfmt formatting checks ([ddcd97e](https://github.com/griffinmartin/opencode-claude-auth/commit/ddcd97e99864ca434cb3f9961802ae4567b5aef5))

## [1.1.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v1.0.0...v1.1.0) (2026-03-22)


### Features

* add Homebrew formula for brew install support ([#68](https://github.com/griffinmartin/opencode-claude-auth/issues/68)) ([6beb56e](https://github.com/griffinmartin/opencode-claude-auth/commit/6beb56e7f56da35d9fa5724d9cc7d86d4b590c51))

## [1.0.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.7.4...v1.0.0) (2026-03-22)

### ⚠ BREAKING CHANGES

- context-1m-2025-08-07 is no longer sent by default. Claude Max users who relied on automatic 1M context must set the env var.

### Bug Fixes

- make context-1m beta opt-in to fix long context billing errors ([#64](https://github.com/griffinmartin/opencode-claude-auth/issues/64)) ([#65](https://github.com/griffinmartin/opencode-claude-auth/issues/65)) ([f8cb63d](https://github.com/griffinmartin/opencode-claude-auth/commit/f8cb63d69dab178dc3fe9ca4bf7d849e7d0a661a))

## [0.7.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.7.3...v0.7.4) (2026-03-21)

### Bug Fixes

- restore package root shim for plugin resolution ([#61](https://github.com/griffinmartin/opencode-claude-auth/issues/61)) ([cc02950](https://github.com/griffinmartin/opencode-claude-auth/commit/cc02950d789f24bf29b99a33efc13a8dca7a535e))

## [0.7.3](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.7.2...v0.7.3) (2026-03-20)

### Bug Fixes

- handle date-suffixed model IDs and additional long context error message ([4d790a9](https://github.com/griffinmartin/opencode-claude-auth/commit/4d790a9bf0f862a1a547705ec2cd0584cf98d402))

## [0.7.2](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.7.1...v0.7.2) (2026-03-20)

### Bug Fixes

- auto-retry with beta flag fallback for long context errors ([#52](https://github.com/griffinmartin/opencode-claude-auth/issues/52)) ([a6664f4](https://github.com/griffinmartin/opencode-claude-auth/commit/a6664f461cc103c51eff9fca9ebc38aeb6e97a36)), closes [#51](https://github.com/griffinmartin/opencode-claude-auth/issues/51)

## [0.7.1](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.7.0...v0.7.1) (2026-03-20)

### Bug Fixes

- version-gate context-1m beta to opus/sonnet 4.6+ only ([#44](https://github.com/griffinmartin/opencode-claude-auth/issues/44)) ([#47](https://github.com/griffinmartin/opencode-claude-auth/issues/47)) ([75bce64](https://github.com/griffinmartin/opencode-claude-auth/commit/75bce64fef0952fe76076f4ab0b4256b60d8129a))

## [0.7.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.6.0...v0.7.0) (2026-03-20)

### Features

- add env var overrides and retry logic with backoff ([#45](https://github.com/griffinmartin/opencode-claude-auth/issues/45)) ([1335286](https://github.com/griffinmartin/opencode-claude-auth/commit/13352867a1472fe29bc859e66328ff93e75713ff))

## [0.6.0](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.5.7...v0.6.0) (2026-03-20)

### Features

- self-contained auth provider (no builtin dependency, anti-fingerprint) ([#38](https://github.com/griffinmartin/opencode-claude-auth/issues/38)) ([34ae5df](https://github.com/griffinmartin/opencode-claude-auth/commit/34ae5dfe1bbae4c57cc5be86a2dcf25579d85a06))

## [0.5.7](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.5.6...v0.5.7) (2026-03-20)

### Bug Fixes

- write auth.json to both Windows paths to cover all install methods ([#41](https://github.com/griffinmartin/opencode-claude-auth/issues/41)) ([a2c585a](https://github.com/griffinmartin/opencode-claude-auth/commit/a2c585a8a0ebfb7b766be19f51c39294990e11b9)), closes [#33](https://github.com/griffinmartin/opencode-claude-auth/issues/33)

## [0.5.6](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.5.5...v0.5.6) (2026-03-20)

### Bug Fixes

- use stable haiku alias for CLI token refresh ([#35](https://github.com/griffinmartin/opencode-claude-auth/issues/35)) ([d284762](https://github.com/griffinmartin/opencode-claude-auth/commit/d2847621bd315b2d7f5d2ae8fba8009ee6853781))

## [0.5.5](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.5.4...v0.5.5) (2026-03-20)

### Bug Fixes

- use LOCALAPPDATA for auth.json path on native Windows ([#30](https://github.com/griffinmartin/opencode-claude-auth/issues/30)) ([916a2fe](https://github.com/griffinmartin/opencode-claude-auth/commit/916a2fe21096e4f7d8c253a875e8b9e6aad7aab4))

## [0.5.4](https://github.com/griffinmartin/opencode-claude-auth/compare/v0.5.3...v0.5.4) (2026-03-20)

### Bug Fixes

- trigger v0.5.4 release ([0429da5](https://github.com/griffinmartin/opencode-claude-auth/commit/0429da5bb205fbf195ac87aa4cc671a0ab1e653d))
