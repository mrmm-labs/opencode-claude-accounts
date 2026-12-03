## Context

`forecast.ts` already turns the telemetry into a pool pace (EWMA "now", active-time "typical"), learns outside burn from a utilisation-per-token ratio, and simulates the pool forward with resets and ceilings. The dispatcher needs the same model asked a different question: what does one more agent do to it.

## Decisions

### Attribution

- The log row gets `parent` and `agent`. The plugin knows the parent from OpenCode's `session.*` events (already tracked by the tracer); a session first seen without an event is looked up once with `client.session.get` in the background. The session tree is rebuilt from the rows (latest non-empty parent per session), so another process's sessions resolve with no access to OpenCode's storage.
- Old rows have no session or parent: they count as roots of an unknown session and never as a subagent.
- Utilisation is attributed with `k x f(model) x cost`. `cost` is the list price of the request (otel.ts `costUsd`), which already prices Opus, Sonnet and Haiku apart and the cache tiers apart. `k` is the account's learned utilisation per USD, using forecast.ts's median-ratio learner on 5-minute buckets. `f(model)` corrects the price prior when the data disagrees: the median of (bucket ratio / account k) over buckets where one model is at least 80% of the cost, shrunk to 1 by n/(n+8). With few buckets `f = 1`, so the price table is the answer.

### Pace model (small enough to check by hand)

1. **Level and trend: Holt's damped linear smoothing** of the pool's 10-minute burn series (6 h, the existing `burnHistory`): `l = a*y + (1-a)*(l+phi*b)`, `b = B*(l-l0) + (1-B)*phi*b`, a=0.3, B=0.1, phi=0.9. The pace used is the one-hour-ahead forecast `l + (phi+...+phi^6)*b`, floored at 0. It replaces the EWMA only as the _scale_; the ours/outside split stays forecast.ts's. Why Holt: the EWMA has no trend, so a ramping fleet reads low exactly when the sizing matters, and Holt adds one term to the same family. Damping stops a short ramp being extrapolated forever.
2. **Uncertainty: moving-block bootstrap** over the same series. A scenario concatenates overlapping 3-bucket (30 min) blocks until it covers the horizon; its factor is mean(resample)/mean(series). Blocks keep the burstiness a plain i.i.d. bootstrap would wash out. 200 scenarios, fixed seed (mulberry32, constant), so the same inputs give the same answer.
3. **Forward simulation: `simulate()` from forecast.ts**, unchanged, on slots from the now-exported `poolSlots()`. Each scenario runs the pool at `holtPace x factor + n x agentPace` with outside burn scaled the same way; it passes if no account runs dry before the horizon. P(ok) per fleet size n is one pass over n = 0..12, and it only falls as n grows, so the safe n at confidence q is the largest n with P(ok) >= q. P50, P80 and P90 come from the same table.
4. **Per-agent pace: empirical-Bayes shrinkage.** Posterior mean = (n*x + m*p0)/(n+m), m=3 pseudo-samples, p0 = the next level up: (model, agent, complexity) shrinks to (model, agent), to model, to a price-scaled default. The spread is mean/sqrt(n+m) (coefficient of variation 1 at no data, falling with evidence), and the pace used at confidence q is mean + z_q x spread (z = 0, 0.84, 1.28). With 0 samples the prior stands; with many, the data does.
5. **Explicit work estimates.** Estimated tokens are priced the same way (`k x f x cost`, uncached, so on the high side). The estimate is the total for the piece of work; it is blended with the learned class total with weight n/(n+m) on the learned side. A per-agent pace over the horizon is `min(pace, total/horizon)`.
6. **Horizon**: the latest 5h reset among usable accounts, at least 30 min and at most 5 h ahead. The weekly window is checked over the same horizon with the agent's pace scaled by the pool's attributed 7d/5h ratio; if that ratio is unknown the weekly check is skipped and the output says so.

A strictly better method was considered: a Bayesian structural time series or a GARCH-type model for the pace. They need far more data than a day of bursty traffic provides and are not hand-checkable. Holt plus a block bootstrap is the standard small-sample combination, deterministic with a fixed seed.

### Model choice stays in model-advisor

`opencode-model-advisor` owns "which model for this dispatch": `route()` picks a tier from pins, markers, rules and an optional judge, over a configured ladder. It has no budget input. So capacity does **not** recommend a model. It prints, per model, whether the work fits and the headroom, ordered by list price; the dispatcher or the advisor's rules decide. A direct import between the two plugins was rejected: both are public packages with no dependency on each other, and a sibling path import would couple their releases. If the advisor later wants budget in `route()`, it can call the capacity tool or read the numbers; the pure function has no SDK dependency.

### Cross-process state

Every OpenCode process appends to the one `usage.jsonl` (a single `appendFileSync` of one line, which the OS appends atomically at this size) and to `work.jsonl` the same way. A reader takes both generations and drops a torn final line. `scope: "all"` is therefore a read of shared files, and the test runs two real child processes against one file.

### Warning

On a subagent session's first request the plugin counts distinct subagent sessions with a request on that model in the last 5 minutes (the new one included) and compares with the advised safe count (memoised 60 s). Past it, one toast per session names the model, the count and the advice. `capacityWarn: false` turns it off. It never blocks.

### Sidebar

One row, `agents`, `safe +3 sonnet · +1 opus (P90)`, from the same pure function, memoised 60 s because it reads the usage log.

## Risks

- The price table is the prior for how Anthropic weighs models against the window. The learned factor corrects it, but only where the data has single-model buckets.
- Bootstrap over a few hours of one machine's traffic under-covers rare spikes; P90 is advice, not a guarantee.
