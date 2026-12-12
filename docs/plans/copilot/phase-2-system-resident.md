# Phase 2: Copilot as a system resident

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

With the `copilot` flag on, Mission Control runs **Copilot**:

- It is an always-on built-in resident that the daemon launches at start and relaunches whenever
  its run ends.
- It answers with read-only tools.
- You can customize it through overrides on its shipped defaults.
- It appears in its own section at the top of the Residents page and stays out of the drawer,
  dock and Board.

Users can talk to it from its session; Phase 3 adds the console. Requirements: R1.2, R1.5, R1.11,
R2.6, R2.11, R2.14, R2.15, R3.1 to R3.3.

## 2. Entry criteria

Phase 1 is merged: the digest, the docs tools and the flag exist.

## 3. Scope and non-goals

**In scope:**
- the persona;
- the built-in entry;
- the `system` marker;
- the overrides store;
- the supervisor;
- the caller check;
- the tool list;
- visibility;
- the Residents page section;
- docs.

**Not in scope:**
- the console (Phase 3);
- the learner record, tips and achievements (Phase 4);
- Act tools and self-edit (Phase 5).

## 4. Repository findings and inherited contracts

- `BUILTIN_RESIDENT_SETTINGS` (`src/server/residents/builtin-residents.ts`) entries carry `identity`,
  `persona`, `execution`, `loop`, `authority` and `mcp` partials.
- `reconcileBuiltinResidentProfiles` (`src/server/residents/store.ts`) appends a revision to
  `resident_profile_revisions` when the canonical JSON differs.
- Built-in edits and archives are refused in `manager.ts` and `store.ts`.
- `ResidentManager.launch(profileId, input, options)` can be called inside the daemon. Without
  `mayConsumeControlClick` it never grants session control.
- Restart on new profile is implemented inline in `src/server/residents/routes.ts`: pause with
  `RESIDENT_RESTART_PAUSE_REASON`, `endRun`, `refreshTaskResidentRestart`, then `launch`.
- Web visibility runs through:
  - `residentDrawerEntries` (`src/web/residents/ResidentsDrawer.tsx`);
  - `residentPlacement` (`src/web/lib/resident-placement.ts`);
  - `residentMarksBySession` (`src/web/residents/marker.ts`);
  - `ResidentsDock`;
  - `ResidentProfileLaunchList`;
  - `residentProvider` (`src/web/lib/palette-index.ts`);
  - the `builtins` filter in `src/web/residents/ResidentsPage.tsx`.
- `KIND_MISSION_MCP_TOOLS` and `kindMissionMcpRequirement` live in `src/server/mission-mcp.ts`.
  `sessionControlCaller` (`src/server/session-control.ts`) verifies the signed caller.
- Inherited: C4 and C7 (Phase 1).

## 5. Implementation steps

1. **Persona.**
   - Write `personas/copilot.md` and regenerate with `npm run personas`.
   - It states:
     - the role (a friendly guide that teaches, never a project manager);
     - the boundaries (section 5 of the source plan, Read tools only in this phase);
     - the citation rule (cite `docs/...#anchor` for every procedure; look things up when unsure);
     - "never guess a UI path".
   - The standing instructions are composed as persona, then `COPILOT_DIGEST`, then user
     instructions (R3.3), through the existing contributor order in
     `src/server/residents/launch.ts`. The digest is placed through a Copilot-only contributor
     keyed on `isSystemResident`.
2. **Identity (C1).**
   - Add `system?: boolean` to the built-in settings type, plus `isSystemResident(profile)` in
     `src/shared/residents.ts`.
   - Add the `copilot` entry:
     - identity: `referenceName: "Copilot"`;
     - persona: `copilot`;
     - execution: `claude`, `claude-sonnet-5-5`, `medium`;
     - loop: `delaySeconds: 86400`, `minDelaySeconds: 86400`, `maxDelaySeconds: 172800`,
       `spendCapUsd: 10`, `iterationCap: 200`, so it wakes at most once a day;
     - authority: `controlOtherSessions: false`, `inspectOtherSessions: false`;
     - mcp: `nativeSources: "pinned"` with no servers selected (R2.11);
     - `system: true`.
   - Reconcile appends its revision.
   - Only system residents skip the flagless listing: with `copilot` off, the profile is hidden and
     cannot launch.
   - The Copilot-only contributor adds `SERVICE_VERSION` next to the digest at launch (C7).
3. **Overrides (C5).**
   - Migration: create `resident_profile_overrides` in a `migrate*` helper called from `migrate`
     in `src/server/db.ts`, and bump `CURRENT_DATABASE_SCHEMA_VERSION`.
   - `ResidentProfileOverridesSchema` is a partial of identity (name, referenceName, voice),
     execution, loop, schedule, `mcp` and `instructions`. Persona is excluded.
   - **Field-level execution overrides.** The execution override is
     `ResidentExecutionSectionSchema.partial()`, derived from the section schema rather than
     copied, so a field added later (Phase 0's `fallback`) becomes overridable without a change
     here. `applyProfileOverrides(defaults, overrides)` merges field by field. A field the user
     never overrode keeps following the shipped default, including a new default model, effort or
     fallback shipped in a later release. The one coupling: `agent` and `model` are stored
     together when either is overridden, because a model belongs to its harness. An override
     never stores a field the user did not edit.
   - `applyProfileOverrides(defaults, overrides)`.
   - Reconcile computes `applyProfileOverrides(shipped, stored)` for system residents and appends a
     revision only when the result differs.
   - Routes: `GET`, `PUT` and `DELETE` on `/api/residents/profiles/:id/overrides`. They are
     operator-only and refused to agent callers. `DELETE` is **Reset to defaults**.
   - Each write appends a revision and asks the supervisor to restart (C6).
   - The existing refusal of built-in edits stays for every non-system built-in.
4. **Supervisor and C6.**
   - `src/server/copilot/supervisor.ts`, started in `src/server/index.ts` after the resident loop
     adopts runs.
   - **One live run, enforced durably.** Add `resident_runs.system_live_slot TEXT` (set to the
     profile id for a system resident's run, null otherwise, and cleared when the run ends), with a
     partial unique index `WHERE system_live_slot IS NOT NULL`. Create both in this phase's
     migration. `reserveResidentRun` writes the slot in the same insert. A second live run of a
     system resident is therefore refused by SQLite whichever path asks: start, relaunch, C6,
     or Phase 0's fallback relaunch. `launch` answers such a refusal with the typed conflict
     `system_resident_live`, naming the live run.
   - **Request ids per launch attempt.** Each attempt gets its own `requestId`:
     `copilot:<reason>:<uuid>`, where the reason is `start`, `relaunch`, `restart` or `reset`.
     The supervisor writes the id to the profile's state before calling `launch`, and a retry
     after a crash reuses the stored id, so the retry replays rather than duplicates. Ids are never
     derived from the daemon start, so any number of legitimate launches in one daemon lifetime
     stay distinct.
   - **On start, with the flag on:** adopt a live run, or launch one.
   - **On run end** (the manager's `endRun` path): relaunch after 1 minute. A restart (C6) or a
     fallback relaunch that already started a run makes the timer's launch get
     `system_resident_live`, which the supervisor treats as success and drops. Failed launches retry
     at 5 and then 15 minutes. A third consecutive failure stops relaunching and posts one report
     whose reason the console will show in Phase 3.
   - **Flag off:** stop relaunching, and complete the live run at its next idle moment.
   - **Digest hash change:** restart at the next idle moment.
   - Extract the restart route's steps into a shared function. Implement
     `restartSystemResident(profileId, reason, options?: {resetState?: boolean})` on it (Phase 4
     uses `resetState`). It ends the run and then launches at once with a `restart` request id,
     completing the old task automatically
     through the ordinary task-complete path instead of opening the Complete dialog.
5. **Caller check (C3).** `copilotCaller(c)` in `src/server/copilot/caller.ts`. Switch Phase 1's
   docs routes to it.
6. **Tool list (C2).**
   - `COPILOT_MISSION_MCP_TOOLS` in `src/server/mission-mcp.ts` holds the Copilot-only lookup
     tools, the Read group and the Loop group.
   - Union it into a run's requirement when the task's resident profile `isSystemResident`. It is
     resolved at launch and on resume, where `kindMissionMcpRequirement` is used.
   - The requirement only pre-approves tools on the launch argv: the bundled server registers
     every tool for every session (`MISSION_MCP_TOOLS`), and `withOperatorInputTools` adds
     `request_input` to mcp-client launches. So add a **Copilot tool gate** in the Mission MCP
     call path: a call from a session that `copilotCaller` resolves, for a tool not in
     `COPILOT_MISSION_MCP_TOOLS`, returns the typed refusal `copilot_tool_not_allowed`. The Never
     list and, until Phase 5, the Act group are refused this way. `mission_settings` is matched
     per action (C2): this phase lists `mission_settings:find` and `mission_settings:get`, so a
     `set` call is refused until Phase 5.
7. **Visibility (R2.14).**
   - Hidden from: drawer entries, placement, markers, dock runs, the launch lists and the palette
     resident provider (filter where each list is built, using `isSystemResident`).
   - The Residents page gains a **Copilot** group above Built-in. It holds the resident editor
     bound to the overrides routes, with per-field "overridden" markers, **Reset to defaults**,
     and the existing **View state** and **Reset state** buttons.
   - Reset state is refused while the run is live until Phase 4. Show the refusal text.
8. **Docs.**
   - `docs/residents.md`: Copilot as the one system resident, with overrides, supervision and
     where to find it.
   - The `docs/copilot.md` section on lifecycle and cost.

## 6. Data and compatibility

- **New table** `resident_profile_overrides` and the new column `resident_runs.system_live_slot`
  with its partial unique index; old databases migrate on open, and no existing row is a system
  resident's.
- **Profile identity.** A new built-in profile id, `builtin:copilot`. The state folder is created
  by the existing state code.
- **Flag off.** No run exists and nothing is shown.

## 7. Tests and verification

**Unit:**
- migration on a fixture database of the previous version;
- override merge order and upgrade keeping overrides;
- field-level execution merge: an effort-only override keeps a newly shipped `fallback` and
  default model; a model override stores `agent` with it; no unedited field is stored;
- Reset to defaults;
- non-system built-ins still refuse edits;
- the single-live-run guard: a second reservation for a system resident is refused while one is
  live, from every launch path, and allowed once the run ends;
- a restart followed by the 1-minute relaunch timer leaves exactly one run;
- a crash between storing a request id and `launch` replays on retry;
- before Phase 4 a wake turn can reach only Read, Loop and Copilot-only lookup tools;
- supervisor: the relaunch back-off, the stop after three failures, flag-off
  completion, digest-hash restart;
- `copilotCaller` refuses other residents and non-residents;
- the tool requirement contains no Never tool, and the gate refuses a Never tool and an Act tool
  from Copilot while allowing them for other sessions, and `mission_settings` set is refused
  while find and get pass;
- the supervisor does not relaunch when another run of the profile is already live.

**End to end (fake Claude SDK):**
- `copilot-residents-section.spec.ts`:
  - the flag on starts Copilot;
  - the Residents page shows the Copilot group;
  - the drawer, dock and Board do not show it;
  - editing the spend cap shows the override marker and restarts;
  - Reset to defaults clears the marker.

**Commands:** the full set in the index, including build, smoke and e2e.

## 8. Merge and exit criteria

The phase is done when:
- a fresh state home with `copilot` on starts exactly one Copilot run;
- killing its session relaunches it;
- every test passes;
- with the flag off, behaviour is unchanged.

## 9. Downstream handoff

Later phases rely on:
- C1, C2 (append only), C3, C5 (add keys only) and C6;
- the supervisor's report channel;
- the Copilot group on the Residents page.

## 10. Cross-phase audit

- **Phase 0.** It may merge first or later. Execution overrides are a derived partial of the
  section schema and merge field by field, so `fallback` becomes overridable once Phase 0 adds it,
  and a user who overrides only effort still receives Phase 5's shipped fallback default.
- **Phase 4.** It changes Reset state for system residents through C6, not here.
- **Audit fixes.** The cadence is clamped here (`minDelaySeconds: 86400`), so Phase 4 adds no
  second clamp. The tool gate was added after the audit found that a requirement alone does not
  exclude tools. The relaunch check prevents a race with Phase 0's fallback relaunch.
- **Repair round 1.** The workflow's feasibility judge found two problems. The per-daemon-start
  request id collided with later launches, and the relaunch check was not durable. Per-attempt
  request ids and the `system_live_slot` unique index replace both. Wakes run from this phase on,
  but before Phase 4 they can reach only read-only tools, so no wake can act or speak.
- **Inspector review on PR #2165.** Storing `execution` as a whole section froze shipped defaults
  for anyone who changed one field: they would never get Phase 5's fallback default or a later
  default model. Execution overrides are now per field, as step 3 states.
