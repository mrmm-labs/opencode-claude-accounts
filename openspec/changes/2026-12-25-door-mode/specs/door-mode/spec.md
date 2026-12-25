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

#### Scenario: Another host in the request target

- **WHEN** a call's target is anything but one of the two model paths as written, with no query or `?beta=true`
- **THEN** it is refused, and the login is sent to no host but Claude's

#### Scenario: What is paid for apart

- **WHEN** a call carries a field that is not on the door's list, a tool that is not the job's own, or a tool with a model that is not listed
- **THEN** it is refused on every account, and nothing is sent to Claude

#### Scenario: Headers of the job

- **WHEN** a call carries other headers or betas than those on the door's list
- **THEN** they are left out of the call to Claude

#### Scenario: The pass expires during a call

- **WHEN** a job's pass expires while a call is under way
- **THEN** the call is aborted and the job's address closes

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

### Requirement: A run of a fixed length

With `door.runMinutes` set, the door SHALL NOT renew a login and SHALL serve only until that time has passed since its start.

#### Scenario: A lent login would end during the run

- **WHEN** a lent login is missing, or ends before the run's end plus 15 minutes
- **THEN** the door does not start, and the message names no account and no time

#### Scenario: Claude refuses the login during the run

- **WHEN** a call gets a 401
- **THEN** the door goes on only with a login that another process stored, and otherwise answers 403 with the reason

#### Scenario: The run is over

- **WHEN** a call comes after the run's end
- **THEN** it is refused with 403 and the reason, and nothing is sent to Claude

#### Scenario: Settings for one host

- **WHEN** the control socket's folder has a `claude-auth.jsonc`
- **THEN** its `door` section is used in place of the one in OpenCode's folder

#### Scenario: Settings that do not count whole

- **WHEN** a settings file beside the socket cannot be read, has no `door` section, or is overridden
- **THEN** the door does not start

### Requirement: Paid extra

The door SHALL use paid extra only on an account that allows it, only when a window is spent, and only while the day's booked cost plus the call's worst case fits its daily maximum.

#### Scenario: No daily maximum

- **WHEN** the configuration allows paid extra without a daily maximum
- **THEN** the door does not start and names the setting

#### Scenario: A prompt that may need paid extra

- **WHEN** a call that no booking covers may hold more than 200,000 tokens
- **THEN** its tokens are counted first, and it is refused when they are more or unknown

#### Scenario: Media given by link

- **WHEN** a call that no booking covers has an image or document whose bytes are not in the request
- **THEN** it is refused, and Claude is not called

#### Scenario: Aborted paid call

- **WHEN** a paid call ends before its usage is known
- **THEN** its worst case stays booked

### Requirement: The login never leaves

The door SHALL keep every login out of answers, errors, headers, logs and process arguments.

#### Scenario: Claude echoes the login

- **WHEN** an error from Claude contains the login
- **THEN** the job receives it without the login
