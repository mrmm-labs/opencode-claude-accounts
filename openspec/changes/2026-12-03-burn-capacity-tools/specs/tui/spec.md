## ADDED Requirements

### Requirement: Safe subagent count line

The sidebar SHALL show one line with the advised safe count of additional subagents per model at the configured confidence, and SHALL show nothing when there is no data to advise from.

#### Scenario: Advice available

- **WHEN** the capacity model has a result
- **THEN** the line reads `safe +<n> <model> · ... (P<q>)`
