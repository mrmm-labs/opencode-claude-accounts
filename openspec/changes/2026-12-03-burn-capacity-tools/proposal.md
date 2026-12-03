## Why

A dispatcher session that fans work out to subagents has no way to size the fleet. The pool forecast says how fast the pool drains, but not who is draining it, how much one more Opus or Sonnet agent would add, or whether the pool survives to the next reset. The result is guessing, then a spent pool and downtime.

## What Changes

- **Attribution.** Each request row in the usage log also carries `parent` (the session's parent, so root session vs subagent) and `agent`. `session`, `model` and the token counts are already there. Old rows have none of these and read as "unknown session".
- **`claude_accounts_burn`** (read-only): burn rate of a session or its tree as a share of an account window per hour (5h and 7d), tokens per hour by model, now vs typical and trend, and the odds the pool lasts to the reset (time to exhaustion P10/P50/P90). `scope: "all"` lists every session active on this machine, plus outside load.
- **`claude_accounts_capacity`** (read-only): how many more concurrent subagents per model the pool sustains until the next reset, at a configurable confidence (default P90). Budget numbers only; model choice stays with the model-advisor plugin.
- **`claude_accounts_work_report`**: tokens, utilisation, burn rate and the pool's pace before vs after for one piece of work. Optional declared complexity and estimates are stored as a training sample for the capacity priors.
- **Warning** (no blocking): a toast when a new subagent starts past the advised count for its model.
- **Sidebar**: one line, the advised safe subagent count.
- **Forecast model**: `forecast.ts` is extended, not duplicated: samples may carry list-price cost as the ratio weight, the pool's simulation slots are exported, and the ratio learner is shared.

### Config and files

| Item                                                                  | Default                                  |
| --------------------------------------------------------------------- | ---------------------------------------- |
| `capacityConfidence` (0.5 to 0.99, `CLAUDE_AUTH_CAPACITY_CONFIDENCE`) | `0.9`                                    |
| `capacityWarn` (`CLAUDE_AUTH_CAPACITY_WARN`)                          | `true`                                   |
| `work.jsonl` in the data folder: one line per finished piece of work  | written by `claude_accounts_work_report` |
| tools `claude_accounts_burn`, `_capacity`, `_work_report`             | on, with the existing `tools` switch     |

Nothing here spends another account's quota, so nothing is off by default except what `tools: false` already covers.

### Out of scope

- Blocking or throttling dispatch. The tools advise and the warning is a toast.
- Choosing the model for a dispatch (model-advisor owns that, see design).
- Mixed fleets (3 Sonnet and 1 Opus together): each model is sized alone.
- Machines other than this one: their load shows up only as outside burn.

## Capabilities

### Modified Capabilities

- `agent-tools`: three tools.
- `usage-telemetry`: attribution fields, shared work log.
- `tui`: sidebar line.
- `configuration`: two keys.

## Impact

`src/balance/usage.ts`, `src/index.ts`, `src/config.ts`, `src/paths.ts`, `src/tui/forecast.ts`, new `src/tui/burn.ts`, `src/tui/capacity.ts`, `src/tui/capacity-data.ts`, `src/ui/capacity-warn.ts`, `src/ui/tools.ts`, `tui/claude-auth-tui.tsx`, README.
