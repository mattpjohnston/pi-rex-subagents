# Working on pi-rex-subagents

This is a live extension. Land a change on main only after `scripts/check.sh` passes, and confirm CI on that commit.

Do not stop or restart the Rex server. Do not touch a Rex session you did not create. Do not edit `~/.pi/agent` by hand. A live Rex smoke test creates and removes its own `pirs-h-` session and sets `PI_SUBAGENTS_STATE_DIR` to a temporary directory.

One idea per commit. A behaviour change starts with a regression test that fails without it. A refactor leaves behaviour unchanged.
