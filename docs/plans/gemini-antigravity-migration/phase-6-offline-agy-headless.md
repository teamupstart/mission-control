# Phase 6: Offline LLM jobs on `agy -p`

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5, 7, 8), `phased-plan.md`, `spike-findings.md`. Decisions: D6, D8, D16.

## Outcome
Background jobs (Foreman, Personas, titling, digests, goal refinement) selected to run on Gemini `headless` run through `agy -p` on the operator's agy login. The `@google/genai` (`sdk`) transport is unchanged for API-key users.

## Entry criteria
Phases 1 and 2 are merged. It runs concurrently with Phases 3 and 5.

## Scope
- `src/server/llm/gemini.ts`: the `headless` transport id stays (`GEMINI_TRANSPORTS`, `src/shared/llm.ts:149`, append-only) and now runs agy on the operator's login, with the prompt passed as the findings record (the `-p` value, or stream-json stdin). **`agy -p` rejects `--disable-telemetry`** (exit 2, `spike-findings.md` answer 24), so meeting D8 needs a route chosen and recorded in this phase's PR. One candidate is a one-shot `agy acp --disable-telemetry` session; the other is running `agy -p --output-format json` without the flag, with the operator's sign-off. Parse the agy envelope. Map agy's auth, tier and capacity failures to the existing unauthenticated, provider-failure and capacity paths (`src/server/llm/provider-failure.ts`).
- Tool lockdown: use agy's permission flags so offline jobs cannot write. Keep the Inspector `sandbox: null` decision unless the findings show provider-enforced deny paths.
- The minimum-version gate shared with Phase 3 (the value from `spike-findings.md`). If Phase 3 has not merged yet, add the gate helper here, and Phase 3 reuses it.
- Retire the `gemini` executable only if Phase 3 has already merged; until then the session driver still spawns it, and Phase 3 retires it instead. Retiring keeps the id in `EXECUTABLE_IDS` (append-only) and removes its spawn use. Delete the headless mode of `e2e/fixtures/fake-gemini.mjs`, and the file itself if Phase 3 already removed its ACP mode.

## Non-goals
Any change to the `sdk` transport. Session behaviour.

## Tests and verification
- `test/llm-runner-contract.test.ts` and `test/gemini-llm-runner.test.ts` for the chosen transport's result shape, failures and lockdown: the `-p` JSON envelope, or the one-shot ACP turn.
- E2E: `settings-models-gemini.spec.ts` runs a headless job on the fake through the chosen transport (`fake-agy -p`, or `fake-agy acp`). `fake-agy` mirrors the recorded exit 2 for `-p --disable-telemetry`, so a spec cannot pass with a command real agy rejects.
- Typecheck, lint, konsistent, focused tests, build, smoke, the spec. Operator live item 12.

## Merge and exit criteria
An offline job runs on agy. No code spawns `gemini -p`.

## Downstream handoff
None.

## Cross-phase audit
- Whichever of Phases 3 and 6 merges second deletes the remainder of `fake-gemini.mjs` and the `gemini` executable spawn use.
- The version-gate helper has one owner: whichever of the two phases lands first creates it, and the other reuses it.
