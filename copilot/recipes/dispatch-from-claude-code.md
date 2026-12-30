# How do I set up dispatching from inside a Claude Code session?

1. From a built checkout, run `node dist/cli/mctl.mjs setup`, or choose **Run full setup** under Headless mode in **Settings > Feature flags**.
2. Check the result with `node dist/cli/mctl.mjs doctor`.
3. Open a new Claude Code session.
4. Under a task Claude starts, `Added by Mission Control` lists what its worker got at launch, problems first in amber. **Show what was added** opens each item. No line means nothing was read; the task is unaffected.

Source: docs/headless-mode.md#claude-session-control-preview
