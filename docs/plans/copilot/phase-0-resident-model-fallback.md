# Phase 0: resident model fallback

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

Any resident profile can name a **fallback** harness, model and effort. The fallback is used when:

- the primary harness is unavailable at launch (Claude Code not installed or not signed in);
- the primary provider reports token or usage exhaustion during a run.

The run returns to the primary at the next scheduled wake after the provider's usage window
resets. This is a general advanced resident option behind its own preview flag (R1.3, R2.3 to
R2.5). Copilot adopts it in Phase 5.

## 2. Entry criteria

None. This phase runs alongside Phase 1 and needs nothing from any other phase.

## 3. Scope and non-goals

**In scope:**
- mock-ups and the operator's choice;
- the schema;
- trigger detection;
- relaunch on the fallback;
- return to the primary;
- the editor UI;
- the run surfaces' fallback state;
- docs.

**Not in scope:**
- Copilot's defaults (Phase 5);
- falling back on capacity or overload errors, which already retry in `src/server/sdk/capacity-retry.ts`;
- automatic chains of more than one fallback.

## 4. Repository findings

- `ResidentExecutionSectionSchema` (`src/shared/residents.ts`) holds `{agent, model, effort}`.
  `RESIDENT_AGENTS` is `claude`, `codex` and `gemini`.
- `ResidentManager.launch(profileId, input, options)` (`src/server/residents/manager.ts`) is the only
  launch path. A daemon-internal call with no options launches without a session-control grant;
  the restart route already does this (`src/server/residents/routes.ts`).
- The interactive Claude driver (`src/server/harness/claude/sdk.ts`) reports only
  `SdkTurnFailure = {kind: "capacity"}` (`src/server/harness/types.ts`). It never reads
  `terminal_reason` or `blocking_limit`. The Codex driver is the same. `claudeProviderFailure`
  and `isTokenExhaustion` in `src/server/llm/provider-failure.ts` already classify those results
  for headless calls.
- Setup's `claude-cli` row (`agentStatus` in `src/server/setup/index.ts`) checks only that the
  binary is present. Sign-in is checked by `readClaudeAuthProblem`
  (`src/server/harness/claude/auth-diagnosis.ts`), which runs `claude auth status --json`.
- `loadClaudeRateLimits()` (`src/server/claude-rate-limit-cache.ts`) returns the stored windows with
  `resetsAt`.
- Fake fixtures: `e2e/fixtures/fake-claude.mjs` has capacity and auth failures but no exhaustion,
  and `e2e/fixtures/fake-codex.mjs` has none either.

## 5. Implementation steps

1. **Mock-ups first.**
   - Render two or three layouts of the fallback editor card in the gitignored `docs/mockups/`
     with the mockups skill:
     - a card under Model;
     - a collapsed "Advanced" row;
     - a two-column primary and fallback layout.
   - Ask the operator to choose through `request_input`, with each option's trade-off.
   - Build only the chosen layout. Record the choice in the PR.
2. **Flag.** Declare `resident-model-fallback` (preview, `sessionSetting` read-write) in
   `src/shared/feature-flag-registry.ts`, with an id constant, and mirror it in
   `e2e/fixtures/feature-flag-registry.ts`.
3. **Schema.** Add `fallback` to `ResidentExecutionSectionSchema`:
   - `null` or `{agent, model, effort, triggers: ("harness-unavailable" | "provider-exhausted")[],
     returnPolicy: "next-wake"}` (the only return policy for now);
   - default `null`;
   - `fallback.agent` must differ from `agent`;
   - export `ResidentExecutionFallbackSchema`.

   Old revisions parse unchanged.
4. **Exhaustion in SDK turns.**
   - Extend `SdkTurnFailure` with `{kind: "exhausted"; message}`.
   - In the Claude driver's result handling, classify with `claudeProviderFailure`, mapping
     `token_exhausted` to `exhausted`.
   - In the Codex driver, apply `isTokenExhaustion` to the error text it already inspects.

   Every existing consumer of `turn_done.failure` keeps today's behaviour for `exhausted` unless
   it opts in. Check each `switch` over `failure.kind`.
5. **Run fallback state.**
   - Add `resident_runs.execution_slot TEXT NOT NULL DEFAULT 'primary'` (values `primary` and
     `fallback`) and `fallback_reason TEXT` through `addColumn` in `src/server/db.ts`, and bump
     `CURRENT_DATABASE_SCHEMA_VERSION` with its numbered comment.
   - Publish both on the run wire type.
6. **Launch-time trigger.**
   - In `ResidentManager`, before starting a run whose profile has a fallback with
     `harness-unavailable`, resolve primary availability: Setup's presence check, then
     `readClaudeAuthProblem` for Claude.
   - If the primary is unavailable, launch with the fallback execution and
     `execution_slot = 'fallback'`. Record the reason.
7. **Mid-run trigger.**
   - When the resident loop observes `turn_done` with `failure.kind === "exhausted"` on a run whose
     profile has `provider-exhausted`, end the run as Restart on new profile does.
   - Then launch the same revision on the fallback through `ResidentManager.launch`, with
     `requestId` derived from the run id plus `fallback`.
   - Re-queue the last human message that got no answer, if one exists.
   - All of this lives in one function, `relaunchOnFallback(runId, reason)` in
     `src/server/residents/fallback.ts`. A replayed `requestId` is idempotent.
8. **Return.**
   - At each scheduled wake of a run on its fallback, ask `primaryAvailableAgain(run)`. For
     Claude it is true when every stored window's `resetsAt` has passed and
     `readClaudeAuthProblem` is null.
   - When true, call `relaunchOnPrimary(runId)` instead of sending the wake. The new run receives
     the wake.
   - **No wake scheduled.** A fallback run whose wake is off (paused by preference, or Copilot's
     Daily wake off) would otherwise never return. For such a run the loop arms a return check
     at the latest stored `resetsAt`, or hourly when none is stored. The daemon also runs the
     check once at start for every adopted fallback run.
   - A return check relaunches only at an idle moment: no turn in progress and no queued human
     message. If the run is busy, the check re-arms for its next idle observation.
   - Human messages never trigger a return themselves.
9. **Without the flag,** `fallback` is ignored at launch and at turn end. The editor hides it.
10. **UI.**
    - The chosen editor layout goes in the resident profile editor. Its Model picker reuses the
      catalog, and it shows a "spend cap unavailable" warning for an unpriced fallback.
    - A **Fallback** chip goes on resident cards, the Console band and the dock: "On fallback:
      GPT Terra, Claude usage limit".
11. **Docs.**
    - `docs/residents.md`: a new "Model fallback (preview)" section.
    - `docs/feature-flags.md`: list the flag.

## 6. Data and compatibility

- **New columns.** `resident_runs.execution_slot` and `fallback_reason`, both additive. Existing
  rows read as `primary`.
- **Profile revisions.** They gain an optional field. No backfill.
- **Spend.** The cap is per profile and spans both runs, as today.
- **Conversations.** A fallback always starts a new conversation, because conversations cannot
  move between harnesses.

## 7. Tests and verification

**Unit (`test/`):**
- schema defaults and validation (same agent refused);
- `claudeProviderFailure` mapping in the Claude SDK result path, using a recorded
  `blocking_limit` frame;
- the Codex exhaustion mapping;
- `relaunchOnFallback` idempotency and message re-queue;
- `primaryAvailableAgain` against stored `resetsAt`;
- a fallback run with no scheduled wake returns at the armed check, and at daemon start;
- a return check that finds a turn in progress or a queued human message waits for the next idle
  moment;
- flag-off ignores the fallback.

**End to end:**
- Add `E2E_CLAUDE_USAGE_LIMIT` to `e2e/fixtures/fake-claude.mjs`. It emits an error result with
  `terminal_reason: "blocking_limit"` and usage-limit text.
- `e2e/specs/resident-model-fallback.spec.ts`:
  1. configure a fallback in the editor;
  2. launch;
  3. send the trigger prompt;
  4. assert the run continues on fake Codex, the chip shows, and the re-queued message is
     answered.

**Commands:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`,
`npm run build`, `npm run smoke`, `npm run test:e2e`, and `npm run copilot-knowledge` if Phase 1
has merged first. Attach editor screenshots to the PR.

## 8. Merge and exit criteria

The phase is done when:
- the operator chose a mock-up;
- all the tests above pass;
- with the flag off, resident behaviour and snapshots are unchanged;
- the docs are updated.

## 9. Downstream handoff

Phase 5 relies on these and must not rename or reshape them:
- `execution.fallback`, `ResidentExecutionFallbackSchema`;
- `relaunchOnFallback` and `relaunchOnPrimary`;
- the run fields `execution_slot` and `fallback_reason`;
- the chip component;
- the `exhausted` turn failure kind.

Phase 2 stores execution overrides per field, through a partial derived from the execution section
schema, so `fallback` becomes overridable whichever phase merges first (index, Concurrency).

## 10. Cross-phase audit

- **Checked against:** Phase 2's override contract (C5) and Phase 5's use of the slot.
- **Return:** "next daily wake" in the source plan is satisfied because Copilot's cadence is
  daily. For other residents it is their next scheduled wake.
- **Repair round 1.** The workflow's feasibility judge found that a fallback run with its wake
  off never returned. The armed return check and the daemon-start check close that gap, and they
  keep the rule that a return never interrupts a human turn.
