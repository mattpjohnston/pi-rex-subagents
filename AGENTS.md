# pi-rex-subagents

Pi owns the session. Rex owns the panes. Do not add another tab manager, notification path, or waiting-dots implementation.

Do not stop or restart the Rex server. Do not touch a Rex session you did not create. Do not edit `~/.pi/agent` by hand. A live Rex smoke test creates and removes its own `pirs-h-` session and sets `PI_SUBAGENTS_STATE_DIR` to a temporary directory.
