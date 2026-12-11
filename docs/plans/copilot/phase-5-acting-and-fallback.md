# Phase 5: acting, fallback and the eval gate

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

Copilot does what you ask, with no confirmation step:
- It schedules and dispatches tasks, edits tasks and schedules, and changes settings (still behind
  Settings > Trust).
- It files questions and reports.

It cannot act on its own:
- A daily wake can never act, whatever the prompt says.

It can change four of its own settings:
- daily wake, tips, teaching level and active hours;
- the change restarts it on the new profile.

Connectors:
- It asks once per connector, then remembers the grant.

Hand-offs:
- It sends ongoing work to Sidekick, with **Launch Sidekick** when Sidekick is not running.

Model fallback:
- It ships with GPT Terra at medium effort as its fallback model, and the console shows when the
  fallback is active.

Before any default-on proposal:
- The eval set guards answer quality.

Requirements: R1.1, R1.9, R2.1, R2.2, R2.9 (Act refusal), R2.10, R2.12 and R3.4 to R3.6, and the
Phase 5 parts of R1.2 and R1.3.

## 2. Entry criteria

Phase 0 and Phase 4 are merged. Phase 0 provides `execution.fallback`, `execution_slot`, the
fallback relaunch and the fake exhaustion fixture.

## 3. Scope and non-goals

**In scope:**
- the Act group;
- the wake refusal of the Act group and `update_copilot_settings`, using Phase 3's turn origin
  (C10);
- `update_copilot_settings`;
- connector grants;
- the Launch Sidekick footer and the Sidekick boundary in the persona;
- Copilot's fallback defaults;
- the fallback chip and its states;
- the eval set as a structural test;
- the by-hand eval procedure;
- docs.

**Not in scope:**
- **Default-on.** It is a separate decision after the by-hand eval.
- **Session control.** It is never granted.

## 4. Repository findings and inherited contracts

- **Turn origin.** Phase 3 added `resident_runs.turn_origin`, `residentTurnOrigin(runId)` and
  `COPILOT_WAKE_REFUSED_TOOLS`. Phase 4 appended `spoken_reply`.
- **Trust.** `mission_settings` set is gated by Settings > Trust (`src/server/session-settings.ts`).
- **Tool requirement.** `KIND_MISSION_MCP_TOOLS` and the Phase 2 requirement union are in
  `src/server/mission-mcp.ts`.
- **Launch with a grant.** `ResidentManager.launch(..., {mayConsumeControlClick})` is the only
  way a resident gets a session-control grant: from a desktop click.
- Inherited: C1 to C9, and Phase 0's schema and relaunch.

## 5. Implementation steps

1. **Act group and refusal.**
   - Append the Act tools to `COPILOT_MISSION_MCP_TOOLS`: `create_task`, `update_task`,
     `dispatch_task`, `cancel_task`, `delete_task`, `create_schedule`, `mission_settings:set`,
     `request_input`, `post_report` and `report_product_issue`.
   - Append the same tools to `COPILOT_WAKE_REFUSED_TOOLS` (C10), so on a wake turn they return
     Phase 4's `copilot_wake_cannot_act` refusal.
   - The Never list stays refused by the Phase 2 gate.
   - Copilot's Act calls carry its signed caller like any session's, so a create made by Copilot
     records Copilot as creator.
2. **`update_copilot_settings`.**
   - Tool and route through `copilotCaller`. Append `update_copilot_settings` to
     `COPILOT_MISSION_MCP_TOOLS` (C2) and, in the same change, to `COPILOT_WAKE_REFUSED_TOOLS`
     (C10). A wake can therefore never change Copilot's settings or restart it; only a human turn
     can.
   - Input is `{dailyWake?, tips?, teachingLevel?, activeHours?}`, and any other key is refused.
   - It writes the Phase 4 override keys, which is how Copilot turns its own wake off (R1.2). At the end of the current turn it calls
     `restartSystemResident(profileId, "self-edit")` (C6), and the old conversation completes
     automatically.
   - Model, spend cap, connectors and instructions are unchanged.
3. **Connectors.**
   - Add `connectorGrants[]` (`{connector, grantedAt, scope}`) to `CopilotLearnerSchema` (C8).
   - Before the first call to a connector tool, the persona asks through `request_input` and
     records the grant through `copilot_record_learning`, which gains a `connectorGrant` variant.
   - As the source plan's risks section states, this rule rests on the persona, with the same
     trust model as Sidekick's notes: grants are visible and revocable, and a daemon-enforced
     grant store is a possible follow-up, not part of this phase.
   - Copilot has no connectors by default. You add them in its profile.
   - Grants appear in What Copilot knows about you, with **Forget**.
4. **Sidekick boundary.**
   - Persona rules: answer once from Read tools; act when asked; for ongoing watching, session
     messages or follow-ups, explain that this is Sidekick's job.
   - The console footer shows:
     - **Open Sidekick**, when a Sidekick run is live;
     - otherwise **Launch Sidekick**, which launches through the existing desktop-click launch
       path so Sidekick receives its grant.
   - Copilot itself never launches Sidekick.
   - Run `npm run personas` after the persona edits.
5. **Fallback defaults.**
   - Set `execution.fallback` on the `builtin:copilot` entry to Codex `gpt-terra` at medium effort.
   - With `resident-model-fallback` off, the field is ignored, as Phase 0 defines.
   - The console's model chip reads `execution_slot` and turns amber with "GPT Terra (fallback)"
     during a fallback. A tooltip gives the `fallback_reason`.
   - The closed tab shows the fallback state.
   - **Both unavailable:** Copilot pauses with the reason on its tab, and the console offers a
     link to Settings > Setup.
6. **Eval set.**
   - Copy the source plan's 32 questions plus 4 traps into `test/fixtures/copilot-eval.json`.
     Rows 2, 4, 5 and 6 cite `docs/dispatch-and-backlog.md#task-kinds`, the heading Phase 1
     added, not the older anchor the source plan notes.
   - `test/copilot-eval.test.ts` checks what the set contains: 32 how-to rows and 4 traps, with
     no act or refusal questions. It checks that:
     - every cited `path#anchor` exists in the docs index;
     - every row has a non-empty expected answer and at least one citation;
     - every trap's expected answer is a stated negative ("there is none", "Mission Control does
       not").
   - Acting and refusals are not part of the eval set. Step 1's unit tests cover them (the Act
     tools on human and wake turns, the Never tools refused by the gate), and so does the
     `copilot-acting` spec.
   - `scripts/copilot-eval.ts` runs the real-model pass by hand and is never run in CI. The
     operator approves its spend. The pass mark is at least 90%, with every answer citing a doc
     anchor.
7. **Docs.**
   - `docs/copilot.md`: acting, the wake rule, self-edit, connectors, Sidekick, fallback and
     the eval.
   - Run `npm run copilot-knowledge` after the docs edits.
   - `docs/security.md`: Copilot never holds a session-control grant.

## 6. Data and compatibility

- **No migration.** The turn origin column is Phase 3's.
- **Overrides and learner record.** No schema version change: the learner record gains an
  optional array.

## 7. Tests and verification

**Unit:**
- every Act tool and `update_copilot_settings` refused on a wake turn and allowed on a human
  turn;
- the Never tools are refused by the gate (`copilot_tool_not_allowed`);
- `update_copilot_settings` refuses model, cap and instructions, and restarts with auto-completion;
- a connector grant recorded, listed and forgotten;
- the eval structural test: citations resolve, every row has an answer and a citation, and every
  trap is a stated negative;
- the fallback default parses and is ignored with the flag off.

**End to end (fake agents):**
- `copilot-acting.spec.ts`:
  - asking "schedule a task to update the README" makes the fake turn call `create_task`, and the
    card appears on the Board;
  - a fixture wake turn tries `create_task`, receives the refusal, and no task appears.
- `copilot-sidekick.spec.ts`: asking Copilot to message a session shows **Launch Sidekick**, which
  launches Sidekick, after which the footer reads **Open Sidekick**.
- `copilot-fallback.spec.ts`:
  - `E2E_CLAUDE_USAGE_LIMIT` exhausts the fake Claude;
  - Copilot relaunches on the fake Codex;
  - the chip reads "GPT Terra (fallback)".

**Commands:** the full set from the index.

## 8. Merge and exit criteria

The phase is done when:
- all of the above pass, including the eval structural test over the 32 rows and 4 traps;
- the final verification in the index holds end to end.

Default-on is then a separate proposal, made once the by-hand eval meets its mark.

## 9. Downstream handoff

This is the last phase. It leaves the following stable for future work:
- C10 with the Act group in the refused set;
- the Act group;
- the persona connector rule and the `connectorGrants` record.

## 10. Cross-phase audit

- **Phase 0.** Its fields are only consumed here, never redefined.
- **Phase 4.** Suggest-only is now enforced by the refusal, not by absence. The learner record gains
  `connectorGrants`, as C8 says.
- **Phase 2.** The requirement union is extended by appending, as C2 says. The supervisor skips a
  relaunch while Phase 0's fallback relaunch has a run live, so the two never race.
- **Audit fixes.** The turn origin moved to Phase 4. The connector rule is persona-level, matching
  the source plan's risks section. Spec names follow the source plan's test plan.
- **Repair round 1.** The workflow's consistency judge found the structural test asking for act
  questions and refusal traps that the approved eval set does not have. The test now checks what
  the set contains (option (a) of the finding), and acting and refusals stay with the
  authorization tests. Phase 0 now returns a fallback run whose wake is off, so Copilot with
  Daily wake off still returns to Claude.
- **Inspector review on PR #2165.** `update_copilot_settings` was missing from the wake-refused
  set, so a wake could change Copilot's settings and restart it. Step 2 now appends it in the same
  change that adds the tool. The turn origin is Phase 3's.
