## ADDED Requirements

### Requirement: Capacity keys

`capacityConfidence` (default 0.9, range 0.5 to 0.99) and `capacityWarn` (default true) SHALL be reachable from the config file, the project file, the inline config and the environment.

#### Scenario: Out of range

- **WHEN** `capacityConfidence` is outside the range
- **THEN** the default applies
