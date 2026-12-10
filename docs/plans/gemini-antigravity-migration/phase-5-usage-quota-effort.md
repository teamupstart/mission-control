# Phase 5: Usage, quota and effort on agy

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5, 7), `phased-plan.md`, `spike-findings.md`. Decisions: D14.

## Outcome
Each Gemini turn's tokens reach `usage_ledger` (priced for API-key and Vertex sign-ins, quota-only for a Google login). The usage views show agy's quota. Effort set in Mission Control applies to the session.

## Entry criteria
Phase 3 is merged.

## Scope
- `usage.ts`: read `PromptResponse.usage` when the findings show it. Otherwise read token counts through Phase 3's transcript locator (D14). Keep the ledger writer and note-key conventions (`docs/agent-guides/change-contracts.md`, usage ledger section). Delete the chat-file usage reading.
- `pricing.ts` and `src/shared/gemini-pricing.ts`: price only when the session's sign-in method is API key or Vertex. For a Google login, record tokens with no dollar cost.
- Quota: a read-only `agy usage --json` probe on the same cadence as other rate-limit sources, shown in the existing usage and rate-limit surfaces.
- Effort: pass `--effort` at launch. If ACP exposes a per-session effort, use it; otherwise a change applies on the next relaunch with resume (`--process-per-session` if needed).

## Non-goals
MCP and skills (Phase 4). The offline runner (Phase 6).

## Tests and verification
- Unit: usage extraction from the Phase 2 fixture and the transcript sample; ledger writer tests; the priced-or-quota decision; effort argument mapping.
- E2E on `fake-agy`: the usage panel shows a Gemini turn; the effort control round-trips.
- Typecheck, lint, konsistent, focused tests, build, touched specs. Operator live items 10 and 11 (effort).

## Merge and exit criteria
A live Gemini turn produces a ledger row. Quota is visible. Effort changes take effect.

## Downstream handoff
None.

## Cross-phase audit
It shares the capability entry with Phase 4 (different keys). It consumes Phase 3's transcript locator without changing its shape.
