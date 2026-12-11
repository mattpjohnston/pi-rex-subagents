# Changelog

## 0.2.0

- Place new subagent tabs immediately after the parent tab via `session.move_window` (gracefully ignored on older Rex releases).
- Guard `split` placement so narrow parent panes (`< 120` columns) or crowded windows (`>= 3` tiled blocks) fall back to an adjacent tab.
- Start `float` panes as minimized floating drawers (`session.set_layer_state`), fall back to an adjacent tab if the window already has an active floating layer, and expand minimized drawers automatically in `focusBlock` and `rex/next_waiting.lua`.
- Retain focused subagent panes on completion: when the child pane is focused, relabel it to `✓ <label>`, keep it open with a notification, mark `keptOpenForFocus: true` in `result.json`, and finalize in the parent without waiting 3 seconds for exit.
- Fix a `cancel()` / `finalize()` race in `attachToRun` where cancelling while finalization was already in flight could return stale `"running"`.
- Add an npm Trusted Publishing (OIDC) workflow (`.github/workflows/publish.yml`) and update Pi devDependencies to `^1.9.1`.

## [0.1.0] - 2026-12-05

First release (KISS architecture built around native Pi and Rex).

- `subagent` runs a task in a fresh Pi session in a Rex pane, with `read`, `inspect`, or `write` access.
- Parallel writers on one repository use `worktree: true`.
- A child session does not register `subagent` or `subagent_control`.
- `subagent_control` lists, waits, and cancels.
- `rex/next_waiting.lua` jumps to the oldest blocked terminal.
