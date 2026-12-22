## ADDED Requirements

### Requirement: Weekly attribution

The attribution used by the burn and capacity tools SHALL learn the 7d utilisation per unit of spend from the long compact samples, across spans of at least three gauge ticks, so that a gauge moving in 1% steps still yields a ratio when the request log is short.

#### Scenario: Short request log, quantised gauge

- **WHEN** the request log holds no 7d rise but the compact samples cover days of a 7d gauge moving in 1% steps
- **THEN** a 7d ratio is learned and a session's attributed 7d rate is above zero

#### Scenario: Gauge reset

- **WHEN** the 7d gauge drops between two samples
- **THEN** the span in progress is discarded and the next span starts from the new reading

### Requirement: Weekly projection in the burn tool

`claude_accounts_burn` SHALL report, per pool account, the 7d utilisation and reset time from the quota reading the status tool uses, the attributed 7d burn rate, and the time to that account's weekly exhaustion, and for the pool the time to weekly exhaustion at P10, P50 and P90 simulated up to the weekly reset.

#### Scenario: Accounts near the weekly limit

- **WHEN** one account reads 93% and another 100% of the 7d window
- **THEN** each is listed with its utilisation and reset time, and the pool's time to weekly exhaustion is finite and earlier than the reset

#### Scenario: Weekly gauge unread

- **WHEN** no account has a 7d reading
- **THEN** the output says the weekly window is not simulated because no reading exists

#### Scenario: Weekly gauge read

- **WHEN** at least one account has a 7d reading
- **THEN** the output does not say the weekly window is not simulated

### Requirement: Weekly window in the capacity tool

`claude_accounts_capacity` SHALL size each model's safe count as the smaller of the count the 5h window sustains and the count the 7d window sustains, and SHALL name the window that binds.

#### Scenario: Weekly window binds

- **WHEN** the accounts are at the top of the 7d window and the 5h window has room
- **THEN** the safe count is 0 for every model and the binding window reads 7d

#### Scenario: Weekly window has room

- **WHEN** the 7d window has plenty of room
- **THEN** the binding window does not read 7d

#### Scenario: More weekly use

- **WHEN** the pool's 7d utilisation rises with everything else equal
- **THEN** the advised count never rises
