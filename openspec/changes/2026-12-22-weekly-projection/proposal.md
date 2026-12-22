## Why

`claude_accounts_burn` and `claude_accounts_capacity` size the fleet on the 5h window only. The weekly (7d) window is the binding one when accounts sit at 93% to 100% of it, yet both tools print "weekly window not simulated (no attributed 7d ratio yet)" and burn shows "7d 0.0%/h attributed".

Two causes:

- The 7d gauge moves in 1% steps. The attribution learner looks for a rise between two 5-minute request buckets, and the request log keeps only about two hours, so it sees no rise and never learns a 7d ratio.
- Even with a ratio, the weekly simulation only ran to the 5h horizon, so it could not say when the week runs dry.

## What Changes

- **Weekly attribution.** The 7d utilisation per unit of spend is learned from the 8-day compact samples over spans that span at least three gauge ticks (rise over tokens sent, median of spans), then converted to the same cost unit as the 5h ratio. The old per-bucket learner stays as the fallback.
- **`claude_accounts_burn`**: per account, the 7d utilisation, the reset time (same quota reading the status tool uses), the attributed 7d burn rate and the time to that account's weekly exhaustion. For the pool, the time to weekly exhaustion at P10/P50/P90, simulated to the weekly reset. The "not simulated" note goes away when the gauge is read.
- **`claude_accounts_capacity`**: the safe count is the tighter of the 5h and 7d windows, and each model says which window binds. The 7d check adds the agents' attributed weekly burn for the 5h horizon on top of the pool's weekly pace, simulated to the weekly reset.
- The sidebar line adds `7d` when the weekly window binds.

### Config and files

No new config keys, files or tools. Nothing here spends another account's quota.

### Out of scope

- Per-model weekly caps (Opus-only gauges).
- Letting agents run for the whole week in the weekly check: they are sized for the current 5h window, as before.
- Changing how status or the balancer reads the weekly gauge.

## Capabilities

### Modified Capabilities

- `agent-tools`: burn and capacity read the weekly window.

## Impact

`src/tui/forecast.ts` (span learner, simulation options), `src/tui/burn.ts`, `src/tui/capacity.ts`, new `src/tui/weekly.ts`, `src/ui/tools.ts` (account names), `src/tui/capacity-data.ts` (none expected).
