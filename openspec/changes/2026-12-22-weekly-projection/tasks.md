## 1. Spec and red tests

- [x] 1.1 Spec deltas and failing tests, committed first (`pnpm test` fails on the new tests only)

## 2. Model

- [x] 2.1 forecast.ts: span ratio learner, `simulate` step and burst options (`pnpm test`)
- [x] 2.2 burn.ts: 7d attribution from the compact samples, 5h-only `run`, weekly outlook (`pnpm test`)
- [x] 2.3 weekly.ts: weekly simulation to the reset, per-account rows (`pnpm test`)
- [x] 2.4 capacity.ts: tighter-of-two safe count and binding window (`pnpm test`)

## 3. Surfaces

- [x] 3.1 formatBurn, formatCapacity, adviceLine, sidebar row, account names in the tools (`pnpm lint`, `pnpm build`, run both tools on local data)

## 4. Ship

- [ ] 4.1 PR, CI, merge
