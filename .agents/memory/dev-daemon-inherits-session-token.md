---
category: verification-recipe
date: 2026-12-10
source-session: sdk:ab9268c7-7726-4ba0-b213-fdd6d6e19294
times-confirmed: 1
---

# A dev daemon launched inside a Mission Control session inherits its API token

When you start a scratch or dev daemon (for example `npm run dev:headless-mode`) from a shell that is itself inside a Mission Control session, the environment carries `MISSION_API_TOKEN` and `MISSION_API_TOKEN_FILE`. Those variables outrank the dev home's own token and trust, so `mctl doctor` fails with a 401 against your own scratch daemon. Unset both variables for the daemon and for the agent you launch before verifying. The launcher already drops them, so apply the same rule to any hand-rolled isolated daemon.
