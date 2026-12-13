# Phase 1. Confirmation gaps and the single-input fallback

## Outcome and entry

After this plan's publication, find and fix why staged replies are never confirmed (D8), add the unstaged single-input fallback (D7), carry the confirmed final's text out of the scan (D1), and give announcement jobs a settled outcome. There is no new flag and no new control. The fixes change one audible thing on purpose: under the existing `voice-spoken-replies` preview, a reply whose final used to stay unconfirmed now gets its eligible line. Everything else this phase adds is consumed by Phase 2 and Phase 3. Mission Control is the only repository. Entry: this plan's publication by merge; no implementation predecessor. Phases 2, 3 and 4 follow.

## Scope and non-goals

In scope: the reason codes, the measured fixes, the D7 fallback, the final text in the scan callback, the `settled` outcome, and their tests and docs. Not in scope: filing or storing reply text, any new flag, setting or control, any change to the evidence a final needs to settle, and answer length. A fix never accepts weaker evidence than today's rules.

## Repository findings and inherited contracts

Inherited from the legacy plan and kept: one final slot per recipient and request (`announcementKey.final`), the claim recorded before handoff (`announcement-claims.ts`), and the speech manager as the only path to a listener.

- `scanWrittenReplies` (`src/server/voice/direct-answer-records.ts`) selects rows for sessions in `registry.sessionIds()` that are staged, recently work-started, or have fingerprints with no bound user record, and skips a row whose caller identity no longer matches `registry.operatorReplyIdentity`.
- `scanDelivery` returns `null` when the transcript cannot be checked through a stable boundary (no snapshot, a different `scan_file`, a shrunk file, a failed or misaligned page) and settles only when `staged_at` is set (`if (!evidence || row.staged_at === null) continue;`).
- A receipt-bound row confirms only when the final carries its receipt; an exact-prose row only when the final's digest matches `proposed_final_hash`.
- `admitWrittenAnswer` (`direct-answer-playback.ts`) speaks nothing for `turn-only` evidence. The callback passes only session, request and evidence.
- `AnnouncementJob` has `handedOff()` but no outcome; `VoiceSpeechManager.finish` knows the final state.

Candidate causes for the 22 voice and 31 typed unconfirmed rows, from reading that code: the session left the registry before the next one-second scan; the caller identity changed (a restart or a runtime move); the transcript file was replaced; the agent left out the receipt line or rewrote the proposed prose; a shared or steered turn; an oversized record whose boundary search was abandoned after 30 s; and a cancelled or aborted turn. These are hypotheses until step 2 measures them.

## Implementation order

1. **Reason codes.** Add nullable `settle_blocker` and `settle_blocker_at` columns to `operator_request_deliveries` with `addColumn` in the existing migration block of `src/server/db.ts`. At every place the scan gives up on a pending row, record one code: `session-gone`, `identity-changed`, `transcript-unavailable`, `file-replaced`, `transcript-shrunk`, `page-misaligned`, `oversized-abandoned`, `receipt-missing`, `prose-mismatch`, `shared-turn`, `cancelled` or `scan-error`. Clear it when the row later settles. Codes are metadata only: no transcript text, request words or takeaway. A row with no code and no final is still in progress.
2. **Measure before fixing.** Run the classifier in a focused script, kept out of the repository, against a read-only copy of the operator database (`mode=ro`), and count rows by code for the last 14 days. Put the counts, not the rows, in the pull request. For each code decide: a defect to fix, or correct behavior (an operator cancel, a genuinely shared turn) to document in `docs/voice.md`.
3. **Fix each defect** with a failing fixture first. The likely fixes, each confirmed or dropped by step 2: keep scanning a row for a short grace period after its session leaves the registry, using the stored `scan_file` and the retained transcript locator; re-read the caller identity from the delivery's own record after a restart instead of dropping the row; restart a replaced transcript from its new file when the native conversation identity is the same; retry an abandoned oversized search on the next scan instead of waiting for growth; and, for `receipt-missing`, renew the receipt instruction through the existing `afterAdditionalInput` path once. A fix may not settle a final on weaker evidence than today's rules accept.
4. **Unstaged single-input fallback (D7).** Keep a row with `staged_at IS NULL`, a bound `request_record_id` and an open native turn (`work_turn_ended_at IS NULL`) in the scan selection while its cursor is `turn:` or `entry:`, for at most 24 hours after delivery. When that turn's final assistant record arrives, settle it with the new evidence kind `unstaged-single-input`, recorded in a new nullable `final_evidence` column (set for every evidence kind from now on). A `shared:` or `uptake` cursor, a null cursor, an abort or a cancel never settles this way. `admitWrittenAnswer` speaks nothing for this evidence, as for `turn-only`, because the row has no reply kind.
5. **Final text in the callback.** Change `OnWrittenFinal` to `(sessionId, requestId, evidence, final: { recordId, text })`. `text` is the written final with a trailing receipt line removed (`parseWrittenReply(...).answer` when present). Thread it through `admitWrittenAnswer`, which ignores it in this phase. Never log it: the existing `[spoken-replies]` warning keeps logging only the error name.
6. **Settled outcome.** Add `settled?(outcome: "finished" | "stopped" | "failed" | "timed-out" | "dropped")` to `AnnouncementJob`. `VoiceSpeechManager.finish` calls it exactly once per admitted announcement with its final state; `dropped` covers eviction under queue pressure and `revalidate` drops. `open` returning null means not admitted, and the producer treats it as `dropped` itself. `finished` requires the listener's `ended` event with outcome `finished` and no stop requested. Document the contract in the interface comment.
7. **Docs.** In `docs/voice.md` under Direct spoken answers, describe which unconfirmed cases are expected and that an unstaged single-input reply now counts as confirmed (silently).

## Data, migration and compatibility

| Case | Behavior |
| --- | --- |
| `voice-spoken-replies` off | Nothing is spoken, as before. Reason codes, `final_evidence` and unstaged settlement still write metadata on delivery rows; no UI or speech reads them. |
| `voice-spoken-replies` on | Fixed causes now confirm, so their eligible answer or completion line plays once. Unstaged single-input finals settle silently. All other lines are unchanged. |
| Upgrade | Three additive nullable columns. Rows written before this phase have no code and no `final_evidence`; a still-pending one gets a code on its next scan, and a settled one stays as it is. Old databases open through the existing migration path. |
| Restart | The scan resumes from `scan_offset`; codes persist; the identity fix (step 3, if confirmed) lets a row staged before the restart settle after it. |

## Verification and exit

C1 to C4 from the root plan. Cover each reason code with a fixture; each confirmed defect with a regression that fails before the fix; unstaged single-input settlement for Claude CLI and SDK, Codex CLI and SDK, and Pi paths using the existing adapter fixtures; shared, steered, aborted and cancelled turns staying unsettled; a restart between delivery and final; `settled` for refusal, eviction, stop before handoff, listener stop, timeout and finish; and the final text with and without a receipt line. Reproduce the dominant cause end to end first: a Playwright spec drives a fake harness through the operator send, shows that no final line queues before the fix, and shows the final speech job after it (start from `e2e/specs/spoken-answer-adapters.spec.ts` and `voice-spoken-receipt.spec.ts`).

- `node --test --import ./test/setup-state.mjs --import tsx test/direct-answer-records.test.ts test/voice-speech.test.ts test/voice-inbox-announcements.test.ts` plus the new reason-code, fallback and outcome tests.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and the new and touched specs under `npm run test:e2e` (CI runs the full suites).

Merge when every observed code is fixed or documented, the fallback and outcome contracts are tested, and the existing spoken-reply suites pass unchanged.

## Downstream contract

Phase 2 consumes the final text, `final_evidence` (including `unstaged-single-input`) and `settled`. Phase 3 consumes `settled` and must keep `finished` meaning "the last part ended without a stop". No later phase adds a second settlement path or reads transcript text outside the scan.

## Cross-phase audit

- The `settled` hook is owned here rather than by Phase 2 or Phase 3 (the scout report placed the playback outcome with answer length). Phase 2 reads it for a single line and Phase 3 keeps it true across parts, so neither feature phase owns the other's contract.
- The callback signature, `final_evidence` values and the `unstaged-single-input` name are fixed here. Phase 2 reads them unchanged. Phases 3 and 4 do not read them.
- Reconciled with Phase 2: an `unstaged-single-input` final has no reply kind, so it speaks nothing and files without a spoken version.
