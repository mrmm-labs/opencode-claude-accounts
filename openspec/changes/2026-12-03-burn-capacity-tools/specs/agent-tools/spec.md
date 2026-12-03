## ADDED Requirements

### Requirement: Burn tool

`claude_accounts_burn` SHALL report, read-only, how fast a session and its subsessions drain the pool, and whether the pool lasts until the reset.

#### Scenario: Report contents

- **WHEN** the tool runs for a session
- **THEN** it reports the share of an account window burned per hour (5h and 7d), tokens per hour by model, now against typical with a trend, and the time to exhaustion at P10, P50 and P90

#### Scenario: Session with subagents

- **WHEN** the session has two subagent sessions and `include_subsessions` is true
- **THEN** the report counts the tokens and utilisation of all three

#### Scenario: Root only

- **WHEN** `include_subsessions` is false
- **THEN** only the root session's requests count

#### Scenario: Old rows

- **WHEN** rows carry no session
- **THEN** they are never counted as a subagent

#### Scenario: Trend

- **WHEN** the last 30 minutes burned at least 10% more than the 30 before
- **THEN** the trend reads rising with the percentage; at least 10% less reads falling; otherwise flat

#### Scenario: Same inputs

- **WHEN** the tool runs twice on the same data
- **THEN** every figure is identical

#### Scenario: All sessions

- **WHEN** `scope` is `all`
- **THEN** it lists every session active in the last N minutes with its subtree count, and the outside burn

#### Scenario: Two processes

- **WHEN** two OpenCode processes have each appended their sessions to the shared log
- **THEN** `scope: "all"` lists the sessions of both

### Requirement: Capacity tool

`claude_accounts_capacity` SHALL report, per model, how many more concurrent subagents the pool sustains until the next reset at P50, P80 and P90, choose the advice at `capacityConfidence`, and say whether the given work fits. It SHALL NOT choose the model for the dispatcher.

#### Scenario: More outside load

- **WHEN** outside burn rises with everything else equal
- **THEN** the advised count never rises

#### Scenario: No samples

- **WHEN** no past subagent of a model exists
- **THEN** the price-scaled default pace is used and the output says the prior is untrained

#### Scenario: Estimates

- **WHEN** the call carries estimated tokens
- **THEN** they set the work's total, blended with the learned class total by the weight n/(n+3) on the learned side

### Requirement: Work report

`claude_accounts_work_report` SHALL print tokens in and out, utilisation used, burn rate, and whether the pool's pace rose or fell since the session's first request, and SHALL store one training sample per session, the newest replacing the older.

#### Scenario: Reported twice

- **WHEN** a session is reported twice
- **THEN** the capacity priors count it once, with the later figures

### Requirement: Spawn warning

When a new subagent starts and the number of active subagents on its model exceeds the advised safe count, the plugin SHALL show one toast naming the model, the count and the advice, and SHALL NOT block the request. `capacityWarn: false` SHALL turn it off.

#### Scenario: Past the advice

- **WHEN** the advice is 2 and a third subagent on that model starts
- **THEN** one warning is shown for that session

#### Scenario: Within the advice or switched off

- **WHEN** the count is within the advice, or `capacityWarn` is false
- **THEN** nothing is shown
