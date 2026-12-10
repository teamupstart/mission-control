# Phase 5: Quota, pricing by sign-in method, and effort on agy

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5, 7), `phased-plan.md`, `spike-findings.md`. Decisions: D14.

## Outcome
The usage views show agy's quota. Gemini turns on a Google login are recorded as quota-only (no dollar cost), while API-key and Vertex sign-ins stay priced. Effort set in Mission Control applies to the session. Per-turn token usage already reaches the ledger from Phase 3; this phase adds to it and removes nothing.

## Entry criteria
Phase 3 is merged.

## Scope
- Pricing (`pricing.ts`, `src/shared/gemini-pricing.ts`): price a turn only when the session's sign-in method is API key or Vertex. For a Google login, record the tokens Phase 3 writes with no dollar cost. Keep the ledger writer and note-key conventions (`docs/agent-guides/change-contracts.md`, "Ledger tables").
- Quota: a read-only `agy usage --json` probe on the same cadence as other rate-limit sources, shown in the existing usage and rate-limit surfaces.
- Effort: pass `--effort` at launch. If ACP exposes a per-session effort, use it; otherwise a change applies on the next relaunch with resume (`--process-per-session` if needed).

## Non-goals
Token extraction (Phase 3). The offline runner (Phase 6).

## Tests and verification
- Unit: the priced-or-quota decision; the quota probe parser on the Phase 2 sample; effort argument mapping; ledger writer tests.
- E2E on `fake-agy`: the usage panel shows quota and a quota-only Gemini turn; the effort control round-trips.
- Typecheck, lint, konsistent, focused tests, build, touched specs. Operator live items 10 (quota) and 11 (effort).

## Merge and exit criteria
Quota is visible. A Google-login turn shows no dollar cost and an API-key turn stays priced. Effort changes take effect.

## Downstream handoff
None.

## Cross-phase audit
- It consumes Phase 3's transcript locator and ledger rows without changing their shape.
- Revision 3: token extraction moved to Phase 3 (phased-plan finding 7), so merging Phase 3 alone loses no usage data.
