## Context

Every path to a login goes through `readAllClaudeAccounts` and `refreshAccount` in `src/keychain.ts`. Renewal goes through `renewAccount`, `refreshIfNeeded` and `forceRefreshActiveAccount` in `src/credentials.ts`.

A login can leave the plugin, or be replaced, in six ways today. Each needs a stop in this mode:

| Way out                                                             | Where                                                                                                         | Stop                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Copied to `auth.json`                                               | `syncAuthJson`                                                                                                | does nothing                                                                                            |
| Handed to OpenCode to store                                         | connect dialog in `src/index.ts`, `src/v2.ts`                                                                 | not offered                                                                                             |
| Written back after renewal                                          | `renewAccount`, `writeBackCredentials`                                                                        | never renewed, never written                                                                            |
| Replaced by the `claude` CLI or another account                     | fallbacks in `refreshIfNeeded`                                                                                | not reached                                                                                             |
| Provider left to OpenCode's own login or API key                    | `return {}` in `src/index.ts`: at start-up without accounts, and in the auth loader when an API key is stored | plugin keeps the provider in both places and answers with the error                                     |
| Shown to, or replaced by, other plugins' request and response hooks | `send` and `runResponse` in `src/index.ts`                                                                    | hooks get the headers without `authorization`; the plugin sets it just before sending, also on a resend |

## Decisions

1. **One module, `src/token-file.ts`.** It alone reads the variable and the file. `readAllClaudeAccounts` returns its single account, source `token-file`; `refreshAccount` re-reads it.
2. **The variable decides, not the file.** Set but blank, or naming a missing file, is an error and not "unset". Otherwise a typing mistake would silently use another login.
3. **The account exists even when the file is bad.** It then has no token and counts as `unusable`. So the plugin keeps the provider, answers with the reason, and works again once the file is right.
4. **A read failure drops the last token.** The list normally keeps old accounts after an empty read, because a Keychain can be slow. A removed token file means the operator took the token away.
5. **The file is read again at most every 30 seconds, and at once after a 401.** This is the cache time credentials already have, but today only the source `file` is read again when it ends, and a failed reload keeps the old token on the account. For `token-file` both change: always read again, and clear the token on failure. A 401 with a changed file is retried once; with the same token it is not.
6. **The expiry is unknown.** Internally it is a far date. That alone does not stop a renewal: a 401 forces one whatever the date, and it ends in the `claude` CLI or another account. So `refreshIfNeeded` and `renewAccount` return early for `token-file`, with the token from the file or, when there is none, with nothing. No screen or tool shows an expiry today.
7. **OpenCode 2 gets the provider marked `enabled` in the plugin's provider transform.** OpenCode 2.6.6 then offers its models without a stored login (`activation` in its `provider.ts`), so no entry is needed.
8. **Quota comes only from response headers.** Whether this kind of token may read the usage and profile endpoints is not known, so the plugin does not ask them.

## Risks

- **Anyone who can read the file or the process can use the account until the token is revoked.** The plugin can't lower this. The README says: mount read-only, readable by that user only, revoke when unused.
- **Quota is unknown until the first answer.** With one account there is nothing to choose, so only the display is affected.
- **Decision 7 depends on OpenCode.** It was run with 2.6.6: without a stored login the models are offered and a request arrives. A later version could change that; the answer is then a new design, not a stored token.
