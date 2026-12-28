## 1. Checks and failing tests first

- [x] 1.1 `check:structure` fails when a module other than `src/token-file.ts` names `CLAUDE_CODE_OAUTH_TOKEN_FILE`, or when that module imports a file-writing or process-starting function. Verify: `pnpm lint`, and a planted case of each fails
- [x] 1.2 Failing full-path test: start the plugin with a temporary home, a token file, a second login, a stored API key, a hook that replaces the login and a fake Anthropic server; send a request, then a 401. Assert the token sent, no renewal, no other program, no copy in any file or on the console, nothing shown to the hook, no connect dialog. Verify: `pnpm test` fails for the missing feature
- [x] 1.3 Prove decision 7 in OpenCode 2.6.6 with a made-up token, a fake server and no stored login, on a runner. Stop if the models are not offered. Verify: the request reaches the fake server

## 2. Token file

- [x] 2.1 `src/token-file.ts` reads and checks the file; `readAllClaudeAccounts` and `refreshAccount` use it. Verify: a test per unusable-file case
- [x] 2.2 Stop all six ways out from `design.md`. Verify: test 1.2 passes
- [x] 2.3 New token within 30 seconds and at once after a 401; a removed file stops requests. Verify: tests with a moved clock
- [x] 2.4 Clear errors, no usage or profile request. Verify: tests on the error text, the account tools and the fake server's request list

## 3. Ship

- [x] 3.1 README, `docs/architecture.md` and `docs/LIMITS.md`: set-up, safe mounting, revoking, OpenCode 2 only. Verify: `pnpm lint`
- [ ] 3.2 Draft PR, green CI, one security review of the final head. Verify: both linked in the PR
