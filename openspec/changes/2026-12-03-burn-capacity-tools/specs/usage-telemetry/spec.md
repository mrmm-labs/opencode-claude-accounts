## ADDED Requirements

### Requirement: Attribution fields

Each request row SHALL carry `parent` and `agent` when known, next to `session`, `model` and the token counts. A reader SHALL treat their absence as an unknown session and root.

#### Scenario: Subagent request

- **WHEN** a request comes from a session whose parent is known
- **THEN** the row carries that parent

#### Scenario: Old row

- **WHEN** a row written before this change is read
- **THEN** it is attributed to an unknown root session
