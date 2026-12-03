## 1. Data

- [x] 1.1 `parent` and `agent` on the request row, written by the plugin; background parent lookup (`pnpm test`)
- [x] 1.2 Config keys `capacityConfidence`, `capacityWarn` with env, docs (`pnpm test`, config coverage tests)
- [x] 1.3 `work.jsonl` path and append/read with last-wins per session (`pnpm test`)

## 2. Model

- [x] 2.1 forecast.ts: cost weight, shared `learnRatio`, exported `poolSlots`, no change to existing outputs (`pnpm test`)
- [x] 2.2 burn.ts: session tree, attribution, series, Holt, block bootstrap, trend (tests: with and without parent, determinism, trend sign)
- [x] 2.3 capacity.ts: shrinkage, per-agent pace, capacity search, advice line (tests: monotone in outside load, shrinkage with 0/1/many samples, fixed seed)

## 3. Surfaces

- [x] 3.1 capacity-data.ts shell and the three tools (`pnpm lint`, `pnpm build`, run each on local data)
- [x] 3.2 Spawn warning (test: trigger, no trigger, off switch)
- [x] 3.3 Sidebar row (`pnpm lint` incl. check:tui)
- [x] 3.4 Scope all across two processes (test with two child processes)

## 4. Ship

- [x] 4.1 README and llms.txt entries; spec deltas
- [ ] 4.2 PR, CI, merge, rebuild dist in main
