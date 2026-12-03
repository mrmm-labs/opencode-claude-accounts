# Forecast

Will the pool last until capacity returns. Pure: the TUI reads the files and `forecast()` returns numbers (`src/tui/forecast.ts:514`, header at `src/tui/forecast.ts:1-34`).

```mermaid
flowchart LR
  S[samples: utilisation per response] --> R[recentRate and windowAverage]
  S --> O[outsideBurn: other users of the same account]
  R --> M[simulate the pool forward]
  O --> M
  C[quota cache and ceilings] --> M
  M --> T[Forecast: five, week, per account]
```

| #   | Step                                                                                                                      | Gate          | Cite                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------ |
| 1   | Each response is bucketed into 5-minute samples and appended to the samples file; kept 8 days                             | none          | `src/balance/samples.ts:29-30,190`, `src/index.ts:212` |
| 2   | Consumption is the sum of rises in utilisation; a fall is a window turning over                                           | per account   | `src/tui/forecast.ts:159`, `src/tui/forecast.ts:218`   |
| 3   | The "now" pace is an exponentially weighted rate; the "typical" pace is history over time actually worked                 | enough points | `src/tui/forecast.ts:159-195`                          |
| 4   | Outside burn: learn utilisation per token from buckets where this plugin sent tokens, book the unexplained rise to others | per account   | `src/tui/forecast.ts:296,328`                          |
| 5   | Capacity per account is its ceiling (default 1.0), not the full window                                                    | `maxUsage`    | `src/tui/forecast.ts:520-526`                          |
| 6   | Simulate forward in 5-minute steps, refilling each window at its reset                                                    | none          | `src/tui/forecast.ts:407`, `src/tui/forecast.ts:131`   |
| 7   | The sidebar and the capacity view render the result                                                                       | TUI           | `src/tui/burn.ts:491`                                  |
