# pi-rex-subagents

> **Looking for subagents across Claude Code, Codex, Pi, Antigravity, OpenCode, and Copilot CLI?** Start with [**rex-agents**](https://github.com/mattpjohnston/rex-agents): the recommended cross-agent successor with persistent workers, remote Rex hosts, isolated worktrees, minimized floating drawers, and an optional zero-tool Pi watcher for background completions.

`pi-rex-subagents` is a Pi-only extension that runs subagents as interactive Pi sessions inside [Rex](https://www.superlogical.com/rex).

By default, each subagent opens as an unfocused Rex tab placed right next to the parent tab. You can watch the session in the Rex sidebar, type mid-turn to steer, answer dialogs, or run `/subagent-takeover` before interrupting with Escape to keep it as your own session. When a subagent finishes, it writes its final answer to disk and returns the result to the parent. Unfocused panes close automatically. If your cursor is inside the subagent pane when it finishes, the pane relabels to `✓ <label>`, stays open, notifies you, and returns its answer to the parent right away.

## Why this design

- **Quiet panes that respect your focus.** New tabs open unfocused and adjacent to the parent tab via `session.move_window`, and close automatically when finished. If you are focused inside a subagent pane at completion, it relabels to `✓ <label>` and stays open while the parent receives the result immediately.
- **Placement.** A `split` falls back to an adjacent tab if the parent pane is narrower than 120 columns or the parent window already has 3 or more tiled blocks. Each `float` gets its own minimized drawer in the parent window. Opening a drawer through Pi hides other Pi subagent drawers in that window, leaving unrelated floats and taken-over sessions alone.
- **Native Pi sessions.** Subagents are full Pi processes with TUI, saved transcripts, OSC 7501 status, and `--fork` continuation. Multiple foreground calls in one turn run in parallel and return one combined parent answer.
- **Native Rex integration.** Waiting dots, Activity view, desktop notifications, automatic tab cleanup on exit, retention on startup crashes, and pane navigation all use Rex directly. Tool outputs include Rex `session` and `block` IDs so Pi can inspect or arrange panes with the Rex CLI.
- **Isolated git worktrees for parallel writers.** Pass `worktree: true` to run multiple writers on the same repository in isolated worktrees. Clean, empty worktrees are removed automatically. Worktrees with commits or uncommitted changes stay on disk with a `git diff --stat` summary.
- **Flat and event-driven.** Delegation stays at depth 1 with no nested subagent trees, zero polling loops when idle, and a single-line renderer for background deliveries. Press `Ctrl+O` to expand raw output.

## Requirements

Verify these prerequisites before using the extension:

- Pi 1.5.0 or later running inside a local Rex terminal, detected via `rex whoami --json` with `REX_BLOCK` as a fallback anchor for `split` and `float`.
- `git`, required only when you pass `worktree: true`.

## Tools

### `subagent`

| Input                           | Meaning                                                                                                                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                          | Complete, standalone task prompt. Required.                                                                                                                                                          |
| `label`                         | Display name for the Rex pane and tab.                                                                                                                                                               |
| `cwd`                           | Working directory. Defaults to the parent working directory.                                                                                                                                         |
| `worktree`                      | Create an isolated git worktree at `<repo>.worktrees/<label>-<id>` on branch `subagent/<label>-<id>` from `HEAD`, without parent uncommitted edits.                                                  |
| `access`                        | `"write"` for full tools by default, `"inspect"` for full tools except `edit` and `write`, or `"read"` for `read,grep,find,ls` with `--no-mcp` while keeping extensions and custom providers loaded. |
| `background`                    | Return immediately so you can keep chatting while a long task runs. Finished results arrive in-loop or coalesced when idle.                                                                          |
| `placement`                     | Optional `tab`, `split`, `float` (an independent minimized drawer), or `detached`. Omit to use the configured default.                                                                               |
| `continueFrom`                  | Fork a previous finished run with `--fork`, resuming inside its kept worktree when present.                                                                                                          |
| `provider`, `model`, `thinking` | Optional overrides. Defaults are inherited from the parent.                                                                                                                                          |

### `subagent_control`

Use `subagent_control` to inspect or manage runs in the current session:

- `list` returns this session's subagents, status, waiting state, worktrees, actual launch placement (including fallbacks), and Rex IDs.
- `wait` returns finished results when the named runs finish, the timeout elapses, or a read fails. On a read error it still returns the other ready answers. Only returned results count as delivered.
- `cancel` stops a running subagent and never kills a taken-over session.

## Commands

Run these slash commands from Pi:

- `/subagents` opens an interactive picker for this session's subagents to jump to a Rex pane, cancel a run, or inspect details.
- `/subagents go <label|id>` jumps to a subagent pane, expands it if it is a minimized floating drawer, or reattaches a detached pane as a split.
- `/subagents go next` jumps to the oldest waiting terminal across all Rex sessions.
- `/subagents drawer next` and `/subagents drawer previous` cycle Pi drawers in creation order in the current Rex window. `/subagents drawer toggle` hides the visible drawer or restores the most recently raised one. In the parent or child Pi terminal, use `Ctrl+Alt+Right`, `Ctrl+Alt+Left`, or `Ctrl+Alt+D` respectively. These shortcuts don't replace the Rex bindings for `rex-agents`.
- `/subagents cancel <label|id>` cancels a running subagent.
- `/subagents worktrees` lists and removes leftover `subagent/*` worktrees for this repository. It checks for active runs, including continuations, again before removal.
- `/subagents clear` closes finished panes left open by `keepOpen: true` or failed runs.
- `/subagent-takeover` runs inside a subagent pane to claim ownership so the session stays open and stops reporting back.

## Rex setup

Add `rex/next_waiting.lua` and optional session resume trust rules to `~/.config/rex/init.lua`. `rex/next_waiting.lua` reads Rex's native `program_status` to jump to the oldest blocked terminal in any session, expands minimized floating drawers before focusing, and cycles to the next waiting terminal if you are already on the oldest one.

```lua
dofile("/path/to/pi-rex-subagents/rex/next_waiting.lua")
rex.bind("ctrl+shift+n", "subagents_next_waiting")

if type(rex.set) == "function" then
  rex.set("resume.trust.pi.dir", { "~/Code", "~/repos" })
end
```

The `if type(rex.set) == "function"` guard keeps `init.lua` compatible with older Rex releases and turns on automatic Pi session resume in Rex 1.0.2 and later. Reload Rex after saving:

```sh
rex config reload
```

## Configuration

Create `~/.pi/agent/subagents/config.json` to set user preferences. `placement` is a default that a tool call can override. Concurrency, pane retention, and run retention are user settings only.

```json
{
  "maxConcurrent": 4,
  "placement": "tab",
  "keepOpen": false,
  "keepRunsForDays": 30,
  "piNotifications": "compact",
  "piAutoWake": true
}
```

`placement` may be `"tab"`, `"split"`, `"float"`, or `"detached"`. The default is `"tab"`. Set `"placement": "float"` to keep parallel workers in drawers rather than sidebar tabs.

Native Rex restore clicks bypass Pi shortcuts. The optional [rex-agents drawer listener](https://github.com/mattpjohnston/rex-agents#native-drawer-clicks) handles both registries, including mixed Pi and rex-agents windows. Run only one listener; you do not need to load a second Pi extension.

`piNotifications` controls background results in Pi. The default `"compact"` shows one line with failure details when available. Press `Ctrl+O` to expand. Use `"full"` to show the result immediately or `"silent"` to hide successful batches. Failures remain visible. All three modes send the same result content to the model.

`piAutoWake` defaults to `true`. Set it to `false` to append results without starting an extra turn, even when Pi is idle. Startup, resume and reload always append pending results without waking Pi. Reload Pi after changing these preferences.

Set `PI_SUBAGENTS_STATE_DIR`, `PI_SUBAGENTS_PI`, or `PI_SUBAGENTS_REX` to override default paths.

## Development

Run the full check suite from the repository root:

```sh
pnpm install
./scripts/check.sh
```
