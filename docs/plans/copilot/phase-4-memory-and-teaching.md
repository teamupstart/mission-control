# Phase 4: memory and teaching

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

Copilot remembers what you have learned:
- It records lessons, tips, used features and preferences in a structured learner record that you
  can see and edit.
- It derives a teaching level.
- Copilot alone can read your achievements.

Copilot suggests without being asked:
- Deterministic tip rules light the console badge, within limits that the daemon enforces.
- Once a day it wakes and rewrites the pending tip into one personalized suggestion.

For Copilot, Reset state now works while its run is live.

Requirements: R1.6 to R1.8, R2.7, R2.8, R2.9 (turn origin and the `spoken_reply` refusal),
R2.13 and R4.1.

## 2. Entry criteria

Phase 3 is merged: the console, the C9 store and the header slots exist.

## 3. Scope and non-goals

**In scope:**
- the learner schema and writer;
- `copilot_record_learning`;
- **What Copilot knows about you**;
- live Reset state for system residents;
- the tip engine with rules and rate limits;
- the tip card;
- the turn origin and the wake refusal (C10);
- `spoken_reply` for voice answers, with its wake refusal;
- the daily wake prompt within active hours;
- `copilot_get_achievements` and the rewritten invisibility test;
- the teaching level and its chip;
- Quiet mode and Daily wake off as operator overrides;
- telemetry exclusions;
- docs.

**Not in scope:**
- **Act tools.** Before Phase 5 the Phase 2 gate refuses every one, so suggest-only holds.
- `update_copilot_settings`.
- `connectorGrants`.

## 4. Repository findings and inherited contracts

- **State folder.** The resident state folder and `RESIDENT_STATE_DIR` come from
  `src/server/residents/state.ts`.
- **Reset state.** `resetState` (`manager.ts:498`) refuses while a run is live.
- **Loop store.** In `loop-store.ts`, iterations carry a `trigger` of `launch`, `loop` or
  `run_now`, and human messages go through `humanResidentTurn`.
- **Achievements.** The view is `achievementsView` (`src/server/achievements/store.ts`). Agents
  are refused with `sessionControlCallerRefusal`, which `test/achievements-agent-invisibility.test.ts`
  pins.
- **Telemetry exclusions.** `src/shared/telemetry-sources/action-exclusions.ts`.
- Inherited: C1 to C6 and C9.

## 5. Implementation steps

1. **Learner record (C8).**
   - `CopilotLearnerSchema` in `src/shared/copilot.ts`: `schemaVersion`, `lessons[]`, `tips[]`,
     `featuresUsed{}` and `preferences{}`, as in the source plan's section 3. `connectorGrants`
     arrives in Phase 5.
   - `src/server/copilot/learner.ts` reads the record and writes it atomically (temporary file,
     then rename), validating every write.
   - A malformed file is treated as empty for readers, logs one warning, and makes the console
     show **Memory needs repair** with Reset.
2. **`copilot_record_learning`.**
   - Tool and route, gated by `copilotCaller` and the flag, added to C2.
   - Input is a discriminated union: `lesson` (`taught` / `learned` / `dismissed`, with topic and
     evidence), `preference` set or clear, and `tip` learned or dismissed.
   - It never accepts free text that is longer than a short evidence string.
3. **Turn origin (C10).**
   - Add `resident_runs.turn_origin TEXT` (`wake` | `human`) through `addColumn` in a migration,
     and bump `CURRENT_DATABASE_SCHEMA_VERSION`.
   - **Per-turn semantics.** The column holds the origin of the turn the run is in now, not of
     the run: a run is one long conversation in which wake and human turns interleave.
     `claimResidentWake` sets `wake` when it claims a wake. The loop claims a wake only when the
     session is idle with no pending turns (`loop.ts`), so a wake never overwrites a human turn
     in progress. `humanResidentTurn`, called when a human message is delivered
     (`onTurnDelivered`, and the pending-turn paths in `loop.ts`), sets `human`.
   - **A human message delivered during a wake turn** sets `human` for the rest of that turn.
     From then on the operator is present and has spoken, so later tool calls are treated as a
     human turn. A tool call reads the origin at call time through `residentTurnOrigin(runId)`.
   - A null origin reads as `human` for other residents and as `wake` for a system resident, so
     the refusal fails closed.
   - Add `COPILOT_WAKE_REFUSED_TOOLS = ["spoken_reply"]`. The Copilot gate refuses those tools on
     a wake turn with the typed refusal `copilot_wake_cannot_act` ("record a suggestion with
     copilot_record_learning").
   - In the same change, append `spoken_reply` to `COPILOT_MISSION_MCP_TOOLS` (C2), and give the
     persona one rule: answer aloud through `spoken_reply` only when the turn came from voice.
4. **Feature-use counters.** A daemon observer records the first-seen times of feature uses:
   - from records it already writes (task dispatched, queued, workflow bound, scout run, resident
     launched, voice enabled, palette opened, shortcut used);
   - into `featuresUsed`;
   - as counters and timestamps only, never content.
5. **Tip engine.**
   - `src/server/copilot/tips.ts` holds pure rules, each `{ruleId, fires(records, learner)}`, for
     the 12 rules in the source plan's section 4.
   - It runs on existing daemon events and never calls a model.
   - Enforced limits:
     - at most 2 tips per rolling 24 hours (or the `tips.perDay` override, 1 or 2), and at least
       4 hours apart;
     - half the rate at Advanced; at Expert, only `preview-new`;
     - none for a rule that is `learned` or `dismissed`;
     - no repeat within 14 days.
   - **Landed.** A taught lesson or shown tip moves to `learned` when its feature-use counter or
     achievement appears within 14 days. With no signal after 14 days, the persona may offer it
     once more in another form, then stops.
   - A firing tip is written to the learner record as pending and published as the `copilot_tip`
     event (C9). The store sets `pendingTip`, and the tab shows the badge dot.
6. **Tip card.**
   - Pinned at the top of the console, with **Show me** (sends a prepared question to Copilot),
     **Not now** (hides it until the next tip) and **Don't suggest this** (records `dismissed`
     through an operator route).
   - Each button has a full label.
7. **Daily wake.**
   - A Copilot loop prompt makes the wake review `copilot_get_achievements`, `featuresUsed` and the
     learner record, then call `copilot_record_learning` to replace the pending tip text with one
     personalized suggestion.
   - The profile's `minDelaySeconds: 86400` (Phase 2) already limits it to one wake a day. This
     phase moves the wake into active hours and to the `dailyWake.time` override.
   - The wake sends no spoken reply (refused by step 3), report or notification (Act tools,
     refused by the gate until Phase 5 and by the wake refusal after).
8. **Overrides keys (C5).** Add `tips: {enabled: boolean, perDay: 1 | 2}`, `dailyWake: {enabled:
   boolean, time: "HH:MM" | null}`, `activeHours: {start, end} | null` and `teachingLevel:
   "automatic" | "beginner" | "intermediate" | "advanced" | "expert"` to
   `ResidentProfileOverridesSchema`. These are the four groups R3.4 names (on/off and time, on/off
   and frequency, teaching level, active hours). The console menu's **Quiet
   mode** and **Daily wake off** write them through the Phase 2 overrides route, which restarts
   through C6.
9. **Teaching level.**
   - `copilotTeachingLevel(achievementsLevel, override)` returns Beginner, Intermediate, Advanced
     or Expert from one shared threshold table, `COPILOT_TEACHING_THRESHOLDS` in
     `src/shared/copilot.ts` (levels 1 to 2, 3 to 5, 6 to 8, above 8), as in the source plan's
     section 1.
   - A `teachingLevel` override other than `automatic`, set from the console menu or profile here
     or by Copilot in Phase 5, pins it.
   - Shown as the header chip.
   - The persona omits next-step suggestions at Expert.
10. **Achievements exception.**
   - Append `copilot_get_achievements` to `COPILOT_MISSION_MCP_TOOLS` (C2).
   - `copilot_get_achievements` is a route and tool gated by `copilotCaller`, the `copilot` flag
     and the achievements flag.
   - It returns the level, unlocks with their times, and ladder values, without undelivered
     celebration batches.
   - Rewrite `test/achievements-agent-invisibility.test.ts` so it asserts exactly this exception:
     every other agent is still refused, and `GET /api/achievements` and the `achievements` event
     still refuse agents.
   - Update `docs/achievements.md`.
11. **What Copilot knows about you.** A console menu view of the learner record in plain language
    (Lessons, Tips, Preferences), with **Forget** on each row through an operator route.
12. **Reset state for system residents.** `resetState` on a system resident calls
    `restartSystemResident(profileId, "reset-state", {resetState: true})` (C6): complete the run, clear the folder, relaunch.
    The confirmation text says so. The refusal stays for every other resident.
13. **Privacy and docs.**
    - Persona: the start-of-conversation learner read, the no-repeat rule and the Expert rule.
      Run `npm run personas`, then `npm run copilot-knowledge` after the docs edits.
    - Add every new Copilot route to `ACTION_EXCLUSIONS`.
    - Add the privacy sentence to the greeting and to the settings description.
    - Docs: `docs/copilot.md` (memory, tips, limits, privacy) and `docs/residents.md` (live Reset
      state for Copilot).

## 6. Data and compatibility

- **Learner record.** A new file in an existing folder, with `schemaVersion` 1. Readers ignore
  unknown fields.
- **Overrides.** New keys only.
- **Achievements contract.** Changed by exactly one named exception.

## 7. Tests and verification

**Unit:**
- learner schema and atomic write, malformed-file handling;
- each tip rule's predicate;
- the rate limits, using a fake clock;
- the no-repeat and dismissed rules;
- turn origin from each path, and `spoken_reply` refused on a wake turn only;
- interleaving: wake turn, then human turn, then wake turn on one run, each classified correctly;
  a human message delivered mid-wake switches later calls to `human`; a wake is never claimed
  while a human turn is pending or running;
- the landed rule within and after 14 days;
- the teaching level derivation over all four levels and its pin;
- `copilot_get_achievements` caller refusal for any other session;
- the rewritten invisibility test;
- Reset state on a live system resident;
- telemetry exclusions include the new routes.

**End to end (fake agent):**
- `copilot-tips.spec.ts`:
  - a fixture event fires `first-dispatch`;
  - the tab shows the badge;
  - opening shows the tip card;
  - **Show me** sends the prepared question;
  - a fixture feature use then marks the lesson learned;
  - **Don't suggest this** removes it, and it does not return after another qualifying event.
- `copilot-memory.spec.ts`:
  - What Copilot knows about you lists a recorded lesson;
  - Forget removes it;
  - Reset state, confirmed, empties the list and Copilot restarts.

Run the full command set from the index.

## 8. Merge and exit criteria

The phase is done when:
- tips appear only within the limits;
- the wake can only rewrite a tip;
- the achievements exception is the only one;
- all specs pass.

## 9. Downstream handoff

Later phases rely on:
- C8 (Phase 5 adds `connectorGrants`);
- the overrides keys `tips`, `dailyWake`, `activeHours` and `teachingLevel`, which Phase 5's
  `update_copilot_settings` writes;
- `copilot_tip`;
- the learner writer, which is the only daemon writer (C8).

## 10. Cross-phase audit

- **Phase 2.** The overrides schema gains keys, with no new table, matching C5.
- **Phase 3.** `pendingTip` is filled here, the header chip slot is used, and the menu is extended.
- **Phase 5.** Act tools stay refused by the gate until Phase 5, which appends them to
  `COPILOT_WAKE_REFUSED_TOOLS` in the same change that adds them to C2 (C10).
- **Audit fixes.** The turn origin moved here from Phase 5 so that the `spoken_reply` refusal
  exists as soon as the daily wake does. Teaching levels now match the source plan's four.
  Override keys cover R3.4's time and frequency.
- **Repair round 1.** The workflow's feasibility judge asked how a per-run column classifies
  interleaved turns. Step 3 now states the per-turn semantics and the mid-wake human message
  rule, and the unit tests cover interleaving.
