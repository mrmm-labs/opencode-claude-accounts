# Known limits

Limits we accepted on purpose, and when to lift them. A limit lives here, not in a code
comment: `scripts/check-excuse-comments.ts` refuses comments that excuse a cut corner.
A lint directive that must stay goes in `.excuse-allowlist.json` with a reason, an issue
and an expiry date.

| Where                                      | Limit                                                                                                                                                         | Lift it when                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `src/tui/capacity-data.ts` `appendWork`    | The work log is never rotated; one small line per finished piece of work.                                                                                     | It grows enough to notice. Rotate it like `usage.jsonl`.               |
| `src/tui/traffic.ts` context cost          | Assumes a tool output stays in context for every later turn. Compaction prunes old outputs, so long sessions are overstated.                                  | The number is used for decisions. Use compaction times.                |
| `src/tui/setup.ts` AGENTS.md list          | Mirrors OpenCode's AGENTS.md lookup by hand.                                                                                                                  | It drifts from OpenCode. Read the resolved list from the server.       |
| `src/tui/store.ts` tool calls              | A full scan, about 1-2 s on a busy store.                                                                                                                     | The pause on refresh is noticed. Scan incrementally by rowid.          |
| `scripts/screenshots.ts` `sidebar`         | Mirrors the tree layout in `claude-auth-tui.tsx` by hand.                                                                                                     | The two drift. Lift the layout into `chip.ts`.                         |
| `scripts/state-machine-docs.test.ts` cites | `file:line` cites are checked for existence and range, not content. A shifted cite passes while it stays inside the file.                                     | A stale cite gets through. Switch to symbol cites.                     |
| `src/keychain.ts` `storesPrivately`        | A login too long for the standard input of `security -i` is stored by the plugin through a process argument, as before; the door does not renew such a login. | `security` takes longer lines, or the Keychain is written another way. |
| `src/refresh-lock.ts`                      | When the lock file cannot be written, a renewal goes on without a lock.                                                                                       | A renewal race is seen on a full or read-only disk.                    |
