# How do I set up dispatching from inside a Claude Code session?

1. From a built checkout, run `node dist/cli/mctl.mjs setup`, or choose **Run full setup** under Headless mode in **Settings > Feature flags**.
2. Check the result with `node dist/cli/mctl.mjs doctor`.
3. Open a new Claude Code session.
4. When Claude starts a task for you, the line `Added by Mission Control` under its row names what was added to the worker at launch. Press **Show what was added** to read it.

Source: docs/headless-mode.md#claude-session-control-preview
