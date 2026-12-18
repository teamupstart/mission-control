# `mctl ls` session kinds plan

This change gives `mctl ls` a kinds model: `--tasks`, `--residents`, `--copilot` and `--all`, classified and filtered by the daemon through an optional `kind` query on `GET /dispatch/sessions` and its stream.

The approved requirements, operator decisions and acceptance criteria are in [spec.md](spec.md). They are binding.

## Implementation notes

- Copilot and Sidekick carry `identity.copilot` in their built-in settings (`src/server/residents/builtin-residents.ts`), read through `isCopilotResident` in `src/shared/residents.ts`. `identity.system` is untouched.
- The daemon reads the category from the resident profile's current revision first, so a run pinned before this change still classifies as a copilot.
- A request without `kind` keeps its rows exactly, so Copilot and Sidekick still read `resident` there (an older client's schema rejects `copilot`). Only a request that carries `kind` sees `copilot`.
- A `kind` request lists sessionless tasks that are still to start (backlog or dispatching); `tasks=1` keeps every one.
- A request without `kind` keeps its rows. The ended-state waiver and the backlog rows apply only to a request that carries `kind`.
- Foreman is not a registry session today, so it has no row. A session with no task is `ad-hoc` and `mctl ls` never asks for that kind.
- The stream now includes backlog task rows for a `kind` that includes `task`, and refreshes on task events, so `--watch` matches a one-shot read.
- "Tech Lead" is not a shipped built-in, so it is an ordinary user resident profile and classifies as `resident`.
