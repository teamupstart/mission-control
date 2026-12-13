# Phase 1: Sign-in diagnosis and agy detection

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 6, 8), `phased-plan.md`. Decisions: D2, D3, D18.

## Outcome
An operator whose Gemini CLI login Google refuses sees the real reason and the way forward (Antigravity), instead of "Run gemini in a terminal to sign in". A saved interactive-OAuth choice can no longer hang a launch for 60 s. With the preview flag on, Setup shows whether `agy` is installed, its version, and whether it is signed in.

## Entry criteria
None beyond the planning PR merge. Runs concurrently with Phase 2.

## Scope
- `src/server/harness/gemini/auth-diagnosis.ts`: add the `unsupported-account` kind. Match "no longer supported for Gemini Code Assist for individuals", `IneligibleTierError` and `UNSUPPORTED_CLIENT`. Remedy: "Google stopped serving personal accounts in the Gemini CLI on 2026-06-18. Sign in to Antigravity (`agy acp --login`); Mission Control's Gemini sessions move to it." Keep `authentication` for other `-32000` failures, but drop the "run gemini to sign in" advice for personal accounts.
- `src/server/harness/gemini/sdk.ts` (initialize path): add the `interactive-prompt` kind. A non-JSON line on the ACP stdout before `initialize` answers fails the launch at once with that kind (scout T12b), naming the saved `oauth-personal` choice. Phase 1 owns this kind; Phase 3 reuses it for agy.
- `src/server/llm/gemini.ts:317`: tag the exit-41 "Please set an Auth method" envelope (`"type": "Error"`) as unauthenticated.
- `src/shared/harness-capabilities.ts:1206`: rewrite the model-catalog sign-in hint to match the new remedy.
- Executable `agy`: append to `EXECUTABLE_IDS` (`src/shared/executables.ts:8`) and add the catalog entry in `src/server/executables/catalog.ts`, with override `MISSION_AGY_BIN` and the label "Antigravity CLI". Follow `docs/agent-guides/change-contracts.md` (executables section).
- Setup: with `gemini-integration` on, show agy as installed, its version (`agy --version`) and its sign-in state (`agy usage --json`, read-only, short timeout, no prompt sent). Hidden when the flag is off.

## Non-goals
No change to which engine runs sessions (Phase 3). No ACP traffic to agy.

## Tests and verification
- Unit: classification of the captured scout errors (T2, T4, T9, T12b; the transcripts are in the scout archive report). Copy the minimal error strings into `test/fixtures/gemini/` and do not commit the archive. Fail-fast timing on a fake that prints an OAuth prompt.
- E2E: a spec that turns the flag on and sees the agy row in Setup with signed-in and signed-out states. It uses a spec-local status stub, `e2e/fixtures/fake-agy-status.mjs` (`--version` and `usage --json` only), passed to the daemon as `MISSION_AGY_BIN` through `startDaemon` extra env (`e2e/fixtures/daemon.ts`). Phase 1 does not edit `e2e/fixtures/fake-agents.ts`; the full `fake-agy.mjs` and its `agy` entry there belong to Phase 2, so the two phases can merge in either order.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, focused `node --test --import ./test/setup-state.mjs --import tsx test/gemini-*.test.ts`, and the new e2e spec after `npm run build`.

## Merge and exit criteria
The diagnosis copy and the hint never tell a personal account to sign in to the Gemini CLI again. Setup shows agy. Flag-off behaviour is unchanged.

## Downstream handoff
Phase 3 relies on the executable id `agy`, the override name, the Setup status probe and the kind names. Never rename the `GeminiFailureKind` values added here. Phase 3 moves the Setup spec onto Phase 2's full fake and deletes `fake-agy-status.mjs`.

## Cross-phase audit
- Phase 3 extends `GeminiFailureKind` and reuses `unsupported-account` for agy tier refusals and `interactive-prompt` for agy's interactive login prompt.
- Revision 5 (Inspector review): `interactive-prompt` is added here, not in Phase 3, because this phase is the first to use it.
- Phase 6 relies on the `agy` executable id.
- Revision 4 (Plan Validation repair round 1): the minimal fake is a separate spec-local stub, not an entry in `fake-agents.ts`, so Phase 2 owns the fake registry alone and Phases 1 and 2 stay concurrent.
