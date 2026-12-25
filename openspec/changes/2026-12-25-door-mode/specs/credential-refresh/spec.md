## ADDED Requirements

### Requirement: One renewal at a time

Renewing an account's login SHALL hold the account's lock from reading the stored login until the renewed one is stored, on every path that renews.

#### Scenario: Two processes find the login expired

- **WHEN** two processes renew the same account at once
- **THEN** one token request is made and both hold the login that is stored

#### Scenario: The other process does not finish

- **WHEN** the lock is still held after the wait
- **THEN** no renewal is made without it
