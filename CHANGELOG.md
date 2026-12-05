# Changelog

## [0.1.0] - 2026-12-05

First release (KISS architecture built around native Pi and Rex).

- `subagent` launches fresh, interactive Pi processes in unfocused Rex panes (`tab` by default, or `split` / `float` / `detached`) with `write`, `inspect` (`--exclude-tools edit,write`), and `read` (`--tools read,grep,find,ls --no-mcp`) access modes, depth-1 flat delegation, and `--fork` session continuation (`continueFrom`).
- Isolated git worktrees (`worktree: true`) under `<repo>.worktrees/<label>-<id>` for parallel writers, with automatic cleanup when clean and `git diff --stat` summaries when uncommitted changes or unmerged commits remain.
- `subagent_control` (`list`, `wait`, `cancel`) plus `/subagents` picker and subcommands (`go`, `go next`, `cancel`, `worktrees`, `clear`) and `/subagent-takeover` inside child panes.
- Event-driven background delivery (`turn_end`, `agent_before_settle`, coalesced idle delivery) with a quiet 1-line `subagent-results` renderer and compact tool renderers.
- Native Rex waiting status (`program_status` + `project_trust` OSC 7501 bridge) and `rex/next_waiting.lua` action to jump and cycle across waiting terminals.
