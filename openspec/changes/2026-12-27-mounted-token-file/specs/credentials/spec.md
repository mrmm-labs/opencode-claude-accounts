## ADDED Requirements

### Requirement: Mounted token file

When `CLAUDE_CODE_OAUTH_TOKEN_FILE` is set, the plugin SHALL use the token in the file it names as the only account, and SHALL NOT read the Keychain or a credentials file. The variable is not set by default.

#### Scenario: Token file beside other logins

- **WHEN** the variable names a file with a token and the Keychain or `.credentials.json` holds a login
- **THEN** exactly one account exists and requests carry the token from the file

#### Scenario: No stored login

- **WHEN** OpenCode 2 starts with the variable set and no stored Anthropic login
- **THEN** the Anthropic models are offered and a request succeeds

#### Scenario: Variable not set

- **WHEN** the variable is not set
- **THEN** accounts are found as before

### Requirement: A mounted token stays in its file

The plugin SHALL NOT renew a mounted token, write to its file, store the token anywhere else, pass it to another program or log it. The connect dialog SHALL NOT be offered, because OpenCode stores what it returns. Request and response hooks of other plugins SHALL NOT receive the token and SHALL NOT be able to replace it.

#### Scenario: Token leaves no copy

- **WHEN** a session starts, sends requests and gets a 401, with debug logging and request capture on
- **THEN** no file under the home, config, data, state or temp folder and no console output contains the token, and the token file is unchanged

#### Scenario: No renewal

- **WHEN** a request gets a 401 and the file still holds the same token
- **THEN** no renewal request is sent, no other program is started and the 401 is returned

#### Scenario: Hooks of other plugins

- **WHEN** a hook reads the request headers, sets its own `authorization` or `x-api-key`, or sends the request again
- **THEN** it sees no token, and Anthropic receives the token from the file and no API key

#### Scenario: Usage and profile

- **WHEN** quota or account details would be refreshed
- **THEN** no request goes to the usage or profile endpoint, and quota is taken from response headers

### Requirement: A changed token file is picked up

The plugin SHALL use a new token from the file within 30 seconds, and at once after a 401, without a restart.

#### Scenario: Token replaced after a refusal

- **WHEN** a request gets a 401 and the file holds a different token by then
- **THEN** the request is sent once more with the new token

#### Scenario: File removed

- **WHEN** the file is removed while OpenCode runs
- **THEN** requests fail within 30 seconds and the old token is no longer used

### Requirement: Clear error without a usable mounted token

When the token cannot be used, the plugin SHALL fail the request with an error that names the variable and the reason, and SHALL NOT use another login or an API key. The error SHALL NOT contain the token or any other file content.

#### Scenario: Unusable file

- **WHEN** the variable is blank, or the file is missing, unreadable, empty, or holds anything but one token without spaces, such as a JSON credentials file
- **THEN** the request fails with that reason and nothing is sent to Anthropic, even when an API key is set

#### Scenario: API key stored in OpenCode

- **WHEN** the variable is set and OpenCode holds an API key for Anthropic
- **THEN** requests carry the token from the file, or fail when it is unusable, and never the API key

#### Scenario: Line end

- **WHEN** the token is followed by a line end
- **THEN** it is accepted without it

#### Scenario: Refused token

- **WHEN** Anthropic refuses the token with a 401 and the file has not changed
- **THEN** the plugin reports that the token is expired or revoked and must be replaced

#### Scenario: Expiry display

- **WHEN** a screen or tool shows the expiry of a mounted token
- **THEN** it shows `unknown`

## MODIFIED Requirements

### Requirement: Credential sources

Unless a mounted token file is configured, the plugin SHALL read Claude Code credentials from the macOS Keychain (every `Claude Code-credentials*` entry) first, and fall back to `~/.claude/.credentials.json`, or `$CLAUDE_CONFIG_DIR/.credentials.json` when that variable is set, on all platforms.

#### Scenario: Several Keychain entries

- **WHEN** the Keychain holds more than one `Claude Code-credentials*` entry
- **THEN** each entry is detected as a separate account without configuration

#### Scenario: No Keychain

- **WHEN** the platform has no Keychain or no entry is found
- **THEN** the credentials file is used

#### Scenario: Non-OAuth credentials

- **WHEN** the credentials are not OAuth based
- **THEN** the plugin falls through to standard API key auth

### Requirement: Token refresh

Except for a mounted token, the plugin SHALL refresh a token that is near expiry directly through Anthropic's OAuth endpoint and write the result back to its source.

#### Scenario: Near expiry

- **WHEN** a request needs a token that is about to expire
- **THEN** the token is refreshed before the request is sent

### Requirement: auth.json fallback sync

Except for a mounted token, the plugin SHALL sync credentials to OpenCode's `auth.json` as a fallback, writing both known locations on Windows.

#### Scenario: Sync after refresh

- **WHEN** credentials are refreshed
- **THEN** `auth.json` holds the current token
