## ADDED Requirements

### Requirement: Job address and pass

The door SHALL open, per job, an address on 127.0.0.1 and a random pass that works only at that address, for that job, for the listed models, until it expires or the job closes.

#### Scenario: Pass of another job

- **WHEN** a call reaches a job's address with another job's pass, an expired pass or no pass
- **THEN** it is refused with 401 and nothing is sent to Claude

#### Scenario: Job closed

- **WHEN** a job is closed while a call is under way
- **THEN** the call is aborted and later calls are refused

#### Scenario: Anything but a model call

- **WHEN** a call names another endpoint, a model that is not listed, a foreign Host or an Origin, or its body or the number of calls at once passes the limit
- **THEN** it is refused and nothing is sent to Claude

### Requirement: Account policy

The door SHALL use an account only when the `door` configuration enables it and both its 5h and weekly use are known, recent and under their limits, which default to 85%.

#### Scenario: Limit edge

- **WHEN** an account's use is 84.9% of a window
- **THEN** it may serve
- **WHEN** it is 85%
- **THEN** it may not

#### Scenario: Unknown use

- **WHEN** an account has no reading, an old one, or one whose window has reset
- **THEN** it is not available until read again

#### Scenario: Every account is over its limit

- **WHEN** no account may serve
- **THEN** the answer is 429 with the earliest time one may, and Claude is not called

### Requirement: Paid extra

The door SHALL use paid extra only on an account that allows it, only when a window is spent, and only while the day's booked cost plus the call's worst case fits its daily maximum.

#### Scenario: No daily maximum

- **WHEN** the configuration allows paid extra without a daily maximum
- **THEN** the door does not start and names the setting

#### Scenario: Aborted paid call

- **WHEN** a paid call ends before its usage is known
- **THEN** its worst case stays booked

### Requirement: The login never leaves

The door SHALL keep every login out of answers, errors, headers, logs and process arguments.

#### Scenario: Claude echoes the login

- **WHEN** an error from Claude contains the login
- **THEN** the job receives it without the login
