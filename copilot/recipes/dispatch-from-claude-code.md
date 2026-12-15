# How do I set up dispatching from inside a Claude Code session?

1. From a built checkout, run `node dist/cli/mctl.mjs setup`, or choose **Run full setup** under Headless mode in **Settings > Feature flags**.
2. Check the result with `node dist/cli/mctl.mjs doctor`.
3. Open a new Claude Code session.
4. When Claude starts a task for you, a line under its row, `Added by Mission Control`, names what Mission Control added to the worker at launch, a skipped or partial item first in amber. Press **Show what was added** to read each item's text. If the row shows no such line, nothing was read for it and the task is unaffected.

Source: docs/headless-mode.md#claude-session-control-preview
