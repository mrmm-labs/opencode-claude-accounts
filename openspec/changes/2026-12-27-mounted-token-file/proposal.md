## Why

A host without a person at it, such as a container, has no Keychain and no `claude` login that renews itself. The only way in today is a copy of `.credentials.json`. That copy holds a renewal token, and renewing it on one host can log the other one out.

`claude setup-token` gives a long-lived token for exactly this case. It cannot be renewed and comes without an expiry date, so the plugin refuses it today: `parseCredentials` wants a renewal token and an expiry.

## What Changes

- **New environment variable `CLAUDE_CODE_OAUTH_TOKEN_FILE`** (default: not set). It names a mounted file that holds only the token. While it is set, that file is the only account: the Keychain and `.credentials.json` are not read.
- **The token is never renewed, written, copied or logged.** A new token is picked up from the file without a restart.
- **A missing, empty, malformed or refused token gives a clear error.** The plugin never falls back to another login or an API key.
- **Without the variable nothing changes.**

### Out of scope

- Creating, renewing or revoking the token.
- Several token files, or a token file beside other accounts.
- Door mode for a token file.
- OpenCode 1, which starts a login plugin only after a login was stored.
- `CLAUDE_CODE_OAUTH_TOKEN`: a token in the environment is visible to every child process.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `credentials`: a mounted token file as the only account; the source, refresh and `auth.json` requirements get that exception.
