# Spec: `mctl ls` session kinds - V1

Status: proposed

## Objective

`mctl ls` today lists every live session the daemon holds: task-backed work, resident runs, the
system Copilot and ad-hoc sessions it discovered in a terminal, all in one table. An operator who
wants "what is my work doing" reads past long-running agents, and one who wants "is Copilot up"
reads past everything else.

V1 gives `mctl ls` a kinds model. Each Mission Control concept has its own name and its own flag:

| Kind | What it is | Listed by |
|---|---|---|
| `task` | A Mission Control task: running (has a session) or backlog (no session yet) | bare `mctl ls` |
| `resident` | A long-running agent on a schedule, user-authored or a shipped default (Agent Shepherd, Tech Lead, Bug-fix Inspector, ...) | `--residents` |
| `copilot` | A shipped, in-built helper: Copilot and Sidekick | `--copilot` |

Never listed, in any mode:

- **Ad-hoc sessions**, which Mission Control discovered but did not start. Anything outside Mission Control stays out of `mctl ls`.
- **Foreman**, the coordinator and durable agent. It is neither a resident nor a copilot.

The user is an operator at a terminal, or a script reading `--json`.

## Behavior

### Kind selection

- A bare `mctl ls` lists kind `task`: running task sessions **and** backlog tasks.
- Kind flags **select** and do not add. `--residents` lists only residents. `--copilot` lists only copilots.
  `--residents --copilot` lists both. `--tasks` names the default explicitly, so
  `--tasks --residents` lists tasks and residents.
- `--all` lists every kind: tasks, residents and copilots. It never adds ad-hoc sessions or
  Foreman.
- `--all` with any kind flag is a usage error (exit 2): `--all already lists every kind; drop --residents`.

### Ended sessions

- `--all` **no longer** adds ended and recoverable sessions. This change breaks its old meaning, and it ships
  without a preview flag (an operator decision).
- Every mode lists live rows only, plus backlog for tasks. Ended and recoverable rows appear only when
  named: `mctl ls --state ended`, `mctl ls --state recoverable`. A named ended state lifts
  the daemon's live-only filter for that request.
- The empty-list hint no longer says "add --all to include ended sessions". It names
  `--state ended` instead.

### Filters that stay

`--here`, `--repo`, `--state`, `--provider`, `-o wide`, `--json`, `-w/--watch` and `--no-color`
keep their behavior. They AND with the kind selection, so these hold:

- `mctl ls --here` lists running and backlog tasks in the current repository.
- `mctl ls --here --all` lists every kind in the current repository. A resident with no repository
  is not "here".
- `mctl ls --residents --state working` lists working residents.

### Table

- A new **KIND** column follows NAME in every mode, so a script that cuts columns
  sees one layout. Its values are `task`, `resident` and `copilot`.
- A backlog task reads KIND `task`, STATE `backlog`.
- Row order stays the daemon's. No grouped sections.

### Help and completion

- `USAGE`, `mctl help ls` and shell completion list `--tasks`, `--residents`, `--copilot` and `--all`
  with their new meaning.

## Design

The daemon owns filtering and classification. `mctl` sends flags and never filters rows itself.
This matches the existing `GET /dispatch/sessions` contract.

1. **Copilot classification at the owner.** Add an explicit category to built-in resident
   settings in `src/server/residents/builtin-residents.ts`, marking `copilot` and `sidekick` as
   copilots. Expose it with a shared predicate next to `isSystemResident` in
   `src/shared/residents.ts`. Do **not** reuse `system`: it already carries launch and relaunch
   semantics, and Sidekick is not a system resident.
2. **Wire contract** (`src/shared/home-dispatch-sessions.ts`):
   - Append `"copilot"` to `SESSION_ROW_KINDS`. The enum is append-only, so keep `"ad-hoc"`
     for other callers.
   - Add `kind: z.array(z.enum(SESSION_ROW_KINDS)).optional()` to `SessionListQuerySchema`.
   - An **absent** `kind` keeps today's rows exactly, so `mctl get`, `kill`, `open` and other
     callers that resolve targets through this route do not change. A **present** `kind` narrows
     to those kinds.
   - A `kind` that includes `task` also includes backlog task rows (`sessionlessTaskRows`).
3. **Daemon** (`src/server/home-dispatch/session-list.ts`):
   - `kindOf` returns `copilot` for a run whose profile the predicate classifies as a copilot.
   - `filterRows` applies `kind`.
   - A `state` filter that names `ended` or `recoverable` waives the live-only filter.
   - The stream route (`/dispatch/sessions/stream`) accepts and applies the same `kind`, so
     `--watch` matches a one-shot read.
   - Foreman never yields a row. If it ever runs as a registry session, it is classified out
     explicitly, never by accident. Add a test for this.
4. **CLI** (`src/cli/commands/ls.ts`, `ls-table.ts`, `ls-watch.ts`):
   - Parse the kind flags and always send an explicit `kind=`. With no kind flag that is
     `kind=task`. With `--all` it is `kind=task&kind=resident&kind=copilot`. `ad-hoc` is never sent.
   - Drop `all=1` from `ls` requests.
   - Add the KIND column.
   - Update the empty-line hints.

## Commands

```sh
npm run typecheck
npm run lint
npm run konsistent
node --test --import ./test/setup-state.mjs --import tsx test/mctl-ls.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/mctl-ls-watch.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/home-dispatch-session-list.test.ts
npm test
npm run build && npm run smoke
```

## Testing Strategy

- `test/home-dispatch-session-list.test.ts`:
  - kind classification: a task, a user resident, Agent Shepherd, Copilot, Sidekick and an ad-hoc session;
  - an absent `kind` returns today's rows unchanged;
  - `kind=task` includes backlog;
  - a `state` that names `ended` waives the live-only filter;
  - Foreman yields no row;
  - the stream applies `kind`.
- `test/mctl-ls.test.ts`:
  - each flag combination maps to the expected query;
  - `--all` with a kind flag exits 2;
  - the KIND column renders in default and `-o wide`;
  - the empty-line hints;
  - `--json` rows carry `kind`.
- `test/mctl-ls-watch.test.ts`: `--watch --residents` sends `kind=resident` on the stream.
- `mctl ls` has no dashboard surface, so no Playwright spec is needed. If the dashboard reads
  `SESSION_ROW_KINDS` and draws a new `copilot` value, that surface needs an `e2e/` spec under
  the repository rule.

## Boundaries

- **Always:** keep classification in one place (the built-in registry plus a shared predicate). Keep
  filtering in the daemon. Append to the enums and never reorder them. Keep `src/shared/` free of `node:` imports.
- **Ask first:** changing the route's default for callers that send no `kind`. Changing `mctl resident ls`.
  Showing Foreman anywhere.
- **Never:** filter rows in `mctl`. Branch on concrete agent names outside `src/server/harness/`.
  Overload `identity.system` to mean copilot. Hand-edit `CHANGELOG.md`.

## Success Criteria (acceptance)

1. With one running task, one backlog task, one user resident, Agent Shepherd, Copilot, Sidekick, one
   ad-hoc session and one ended task session in the registry:
   - `mctl ls` lists exactly the running task and the backlog task.
   - `mctl ls --residents` lists exactly the user resident and Agent Shepherd.
   - `mctl ls --copilot` lists exactly Copilot and Sidekick.
   - `mctl ls --residents --copilot` lists exactly those four.
   - `mctl ls --all` lists the six task, resident and copilot rows, and neither the ad-hoc nor the ended session.
   - `mctl ls --state ended` lists the ended task session.
   - No mode lists the ad-hoc session or Foreman.
2. `mctl ls --here` lists only running and backlog tasks whose repository contains the working directory.
   Outside a repository it still exits 2 with the existing message.
3. `mctl ls --all --residents` exits 2 with a message that says to drop the kind flag.
4. Every table, default and `-o wide`, has a KIND column after NAME. A backlog task reads
   `task` / `backlog`. `--json` rows carry `kind` with `copilot` for Copilot and Sidekick.
5. `mctl ls --watch --copilot` adds and removes only copilot rows as they change.
6. A `GET /dispatch/sessions` request with no `kind` returns byte-for-byte the rows it returned
   before this change, apart from Copilot and Sidekick now reading `kind: "copilot"`.
7. `docs/cli.md` and `docs/headless-mode.md` describe the kinds model and the new `--all` meaning,
   and none of them still says that `--all` adds ended sessions.
8. typecheck, lint, konsistent, `npm test`, build and smoke pass.

## Out of Scope (Deferred)

- A preview flag for the change. The operator chose to ship directly.
- Grouped or sectioned output. The KIND column covers it for V1.
- A generic `--kind <k>` flag. The named flags cover V1.
- Listing Foreman status in `mctl ls`. `mctl status` or a Foreman command owns it.
- Changing `mctl resident ls`, which lists profiles, not sessions.

## Open Questions

- None blocking. The implementer confirms where "Tech Lead" is defined (a built-in or a common
  user profile). Either way it classifies as `resident`.
