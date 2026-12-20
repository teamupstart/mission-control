# Phase 6: Remote Control for residents

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (section 5.2; decisions D1, D3,
D16, D18, D21, D27). Index: `docs/plans/remote-control-sdk-sessions/phased-plan.md`. Mock-up:
`docs/plans/remote-control-sdk-sessions/mockups/picks.md` (view 4).

## 1. Outcome

A resident profile can say "Remote Control on while running". Every run of that resident starts
reachable from the phone and stays reachable across relaunches. Any running resident can also be
toggled per run with the Phase 3 control. Copilot is excluded (D27).

## 2. Entry criteria

Phase 3 merged. Runs concurrently with Phases 4 and 5.

## 3. Scope

In scope: the profile section, its operator-only settings key, the profile editor toggle and its
save-time confirmation, enable at launch, re-enable on relaunch, the per-run toggle on resident
cards, tests, `docs/residents.md` and `docs/session-settings-inventory.md`.

Non-goals: Copilot (`CopilotSupervisor`, `restartSystemResident`); inbox tools (Phase 5, already
scoped by task kind); any change to the wake loop.

## 4. Findings and inherited contracts

- Profile schema: `ResidentProfileRevisionSchema` and sections in `src/shared/residents.ts`
  (the `loop` section is the model: a stored section whose absence keeps old revisions working).
- Launch: `ResidentManager.launch` in `src/server/residents/manager.ts`, dispatched as a forced
  SDK task; `SdkSupervisor.start` in `src/server/sdk/supervisor.ts`.
- Relaunch paths for profile residents: restart on new profile (`src/server/residents/routes.ts`)
  and model fallback moves (`relaunchOnFallback`, `relaunchOnPrimary` in
  `src/server/residents/fallback.ts`). Each starts a new run and agent session.
- Wake loop: `ResidentLoop` in `src/server/residents/loop.ts`; a phone message already runs like
  a dashboard message once Phase 4 lands, and the loop is not touched (D21).
- Settings: keys are declared at their owner (`src/server/session-settings-owners.ts`) and listed
  in `docs/session-settings-inventory.md`; see the setting onboarding contract in
  `CONTRIBUTING.md`.
- From Phase 3: `SdkSupervisor.setRemoteControl`, the launch option `remoteControl: { wanted,
  bridgeId }`, the stored bridge id per session, and the confirmation dialog.

## 5. Steps

1. Schema: optional `remoteControl: { onWhileRunning: boolean }` on the profile revision; absent
   reads as off.
2. Setting: declare `residents.remoteControl.onWhileRunning` at its owner, readable by
   `mission_settings`, writable only by the operator, protected with the reason in source plan
   5.2; add the inventory row.
3. Editor: the toggle in the resident profile editor under `src/web/residents/`, per the picked
   mock-up; saving a revision that turns it on shows the confirmation (D18). Not shown for
   Copilot.
4. Launch: after the resident's SDK session starts, if its pinned revision has the setting on,
   call `setRemoteControl(true)` with name `<resident name> · <profile>` (D19) and no
   confirmation.
5. Relaunch: read the previous run's `wanted` and `bridgeId` before ending it, and end it
   through Phase 3's keep-state stop, never the D17 path. When it had Remote Control on (by
   profile or per-run toggle), pass its stored bridge id as `remoteControl.bridgeId` so the new run tries to reattach; on refusal Phase
   3's fallback gives a new link and one notice (D16).
6. Per-run toggle: the Phase 3 control on resident session cards (Phase 3's route already refuses Copilot); turning it off for a run the
   profile turns on lasts until that run ends.
7. Checklist step 8 of source plan 9.3 in `docs/sessions.md`; extend the manual harness with a
   `--resident-relaunch` mode (resume into a new agent session); `docs/residents.md`.

## 6. Data and compatibility

The profile field is optional and stored with the revision; old revisions read as off. No new
columns: the per-session state is Phase 3's.

## 7. Tests and verification

- Unit: schema default; setting access policy (agent write refused); launch enables only when on;
  relaunch passes the previous bridge id; Copilot never enabled by profile.
- E2E (`e2e/specs/remote-control-residents.spec.ts`): turn the setting on with confirmation; a
  resident launched with it shows the Remote chip and link; the per-run toggle disables it.
- Focused runs only; typecheck, lint, konsistent. Run checklist step 8 with the built app and
  record whether reattach into a new agent session kept the link.

## 8. Merge and exit criteria

Tests pass; a real resident with the setting on is reachable from the phone after a restart on a
new profile.

## 9. Downstream handoff

Nothing later depends on this phase. The profile key and field name are final once merged.

## 10. Cross-phase audit

- Uses Phase 3's supervisor method and launch option unchanged; adds no second enable path.
- PR #2526 review: relaunch ends the old run through Phase 3's keep-state stop, so the bridge
  id survives for the reattach.
- If Phase 5 merges first, resident sessions already get the inbox tools with whole-inbox scope;
  if this merges first, they get them when Phase 5 lands. Either order is valid.
