# Phase 3. Work acknowledgments

## Outcome and entry

After publication of the planning bundle and the merge of Phase 2, operators can independently enable a spoken start and a spoken completion for work given to a session or resident. Mission Control is the only repository. Entry requires Phase 2’s verified ID, receipt and final-reply handoff for ordinary typed work, regardless of direct-answer eligibility. Exercise “Fix CI” with Questions only and direct answers disabled: when the two work switches are on, expect one start and one completion for that ID and no direct answer. This delivers the last two of the five controls. Completion describes the agent’s final reply to that request, which may report a blocker or work still running.

## Implementation order

1. Add Work started and Completion acknowledgment to the existing Voice config owner, settings registry and VoiceSettingsPanel, both off by default. Use the same patch validation, two-window updates, source mute and speech master gates as earlier phases. Explain final-reply semantics in the label help and the Voice guide. Keep existing preview preferences and defaults on upgrade.
2. At PendingTurnManager and harness adapters, require evidence that the destination took the identified work for processing. Distinguish a confirmed mapped runtime start or matched steer receipt from transport acceptance. With no authoritative adapter signal, accept a structured start only for an authenticated recipient and its delivered request. Fail silent on incomplete attribution. Do not announce queuing, cancellation, repeated acceptance, a background resident turn or an ordinary question as work.
3. Submit at most one template start under its independent start key. On a verified final for that request discard any unplayed start. Use Phase 2’s single final arbiter to decide category at dispatch. When direct answer and completion both qualify, admit one answer. When only completion is enabled use a safe outcome or a generic reply-ready line without disclosing a disabled answer. Never turn a blocker, opened PR, failed command or partial result into a success claim.
4. Keep each final tied to its actual recipient/request across repeated deliveries, intervening steers, reply retries and resident launches. Session inactivity, a task being closed, a workflow check or PR merge supplies no finality here. A direct request to monitor until merge can speak the factual final reply returned for that request. The feature must not complete tasks, interrupt agents or alter existing work-cycle transitions.
5. Confirm interactive priority over background notices and the Phase 1 stop rules for all five categories. Ensure disabling a single category while queued cannot resurrect its content through a sibling category. Update the event/control reference, opt-out examples and implementation evidence with the full five-category matrix.

## Verification and exit

Phase 3 owns final acceptance for A1, A5, A6 and A12. It adds the acknowledgment cases and verifies the five controls, the shared answer/completion slot and the combined UI across all three phases. Run the complete root acceptance matrix A1–A12 across the merged slices. Exercise two simultaneous senders, repeated identical work, a delayed steer, queued/cancelled work, reverse completion, a blocked final, a fast final ahead of a waiting start, and both final categories enabled. Verify all combinations of the two final toggles. Check master off, source mute, manual mute, call and a restart during handoff. A work acknowledgment must never imply task or PR completion solely because the agent replied.

- `node --test --import ./test/setup-state.mjs --import tsx test/pending-turn-manager.test.ts test/pending-turn-http.test.ts test/voice-config-http.test.ts test/voice-speech-http.test.ts` plus new acknowledgment and combined-final tests.
- Add Playwright coverage connecting each new setting and operator send to the resulting DOM and observed playback job through fake harnesses. Verify live preference synchronization and the written result after an opt-out.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke` and `npm run test:e2e` under the repository’s platform instructions.

Merge when all five categories obey independent settings and a single request can yield at most one start and one final audible response. Preserve the earlier inbox, privacy, voice and recovery behavior.

## Downstream contract and audit

This is the final phase. Reconciliation with Phase 1 preserves the separate start key, source identity, playback lease and before-handoff deduplication. Reconciliation with Phase 2 preserves one final key and the structured written-reply boundary. No additional migration may reinterpret earlier IDs or silently activate work acknowledgments. The only direct implementation edge is Phase 2; Phase 1 is already transitive. All phase tasks depend directly on the planning session’s publication.
