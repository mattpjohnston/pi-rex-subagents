# Changelog

## [0.1.0] - 2026-12-05

First release (KISS architecture built around native Pi and Rex).

- `subagent` runs a task in a fresh Pi session in a Rex pane, with `read`, `inspect`, or `write` access.
- Parallel writers on one repository use `worktree: true`.
- A child session does not register `subagent` or `subagent_control`.
- `subagent_control` lists, waits, and cancels.
- `rex/next_waiting.lua` jumps to the oldest blocked terminal.
