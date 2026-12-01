# Phase 2. Direct spoken answers

## Outcome and entry

After the planning bundle and Phase 1 merge, a directly addressed question can receive a brief spoken answer from the correct session or resident. Typed sends also support an explicit one-message request. Mission Control is the only repository. Phase 1 owns the source voice, mute, validated speech budget, queue and recovery. Work acknowledgment switches remain for Phase 3.

## Implementation order

1. Extend the Voice config owner and VoiceSettingsPanel with Direct answers (initially on), Explicit requests only or Addressed spoken messages (initially addressed), and Questions only or Any message that invites a reply (initially questions). Add a one-send Answer aloud control to the composer with accessible effective-state/disabled labels. Preserve operator text, existing deliveries and the fallback written reply. Document explicit “answer aloud” by voice or text with command-position examples.
2. Assign an opaque originating ID before eligible composer sends, operator dispatch and resolved addressed voice parts enter delivery. Carry identity through src/server/voice/router.ts, src/server/pending-turns.ts, SDK and terminal paths. Scope by actual recipient, operator origin and resident run where applicable. On resend of an existing operation reuse its ID. Independently authored identical sends get distinct IDs. Bind delivery target before classification, treating each split part separately. Old outbox records lacking trustworthy intent may still deliver normally and remain text-only.
3. Use the existing harness registry and authenticated caller transport to carry a structured reply keyed to delivered request and source/run, with kind, finality and optional speech-safe takeaway. Ensure capabilities are exposed through the supported CLI, SDK and extension paths. Use correlation supplied at delivery and a matching written final reply before admitting speech. Persist pending mappings and consumed identity across reconnect/restart. Reject spoofed/foreign IDs, late callbacks for a cancelled request, unattended resident wakes, activity indicators and ambiguous ownership. Do not guess by matching the most recent text or by session idle.
4. Use deterministic checks for explicit commands outside quotations and pasted text. For automatic intent the responder supplies a structured classification of a genuine information request or a broader addressed invitation. The daemon checks operator origin, mode, authorization, per-message intent and enabled state. Inbox dictation/answering, quoted questions, cancelled routing and general mentions cannot trigger answers. A per-message explicit request on work can qualify in either mode, subject to every opt-out.
5. Assemble one final-response candidate per recipient and original request. Persist its eligibility and authorized final delivery, allowing Phase 3 to arbitrate a completion candidate at the same admission point. Prefer the concise authored answer with the Phase 1 generic fallback. Keep answer content out of the deduplication ledger. A replay or stale final must never gain another opportunity. Keep routing clarification and direct answers in the interactive tier. Update docs/voice.md with settings, examples and suppression behavior.

## Verification and exit

Primary A2, plus the direct-answer cases of A1, A6, A9–A12. Test each mode/input pair, the typed and spoken explicit command, per-message UI choice, missing/bad summary and exactly two sentences totaling 25 words. Use fake sessions for supported harnesses, including overlapping requests with reversed final order, identical sends, split addressing, steer and restore. Ensure a request from one resident run cannot be answered by another. Test two windows, source mute, manual mute, call, missing voice and master off at handoff. Include a Playwright spec driving the composer, settings, routed send and visible final reply.

- `node --test --import ./test/setup-state.mjs --import tsx test/pending-turn-manager.test.ts test/pending-turn-db.test.ts test/voice-routing.test.ts test/voice-speech.test.ts` plus new correlation and structured-reply cases.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke` and `npm run test:e2e`. Use fixture binaries and SDK sessions throughout.

Merge when each eligible answer reaches the correct speaker once and unsupported or ambiguous cases retain the written result. Neither a newer session request nor reconnect may steal the response.

## Downstream contract and audit

Phase 3 consumes the immutable recipient/request identity, delivery evidence and verified final-reply record. Keep one daemon arbitration point for final playback, even with multiple eligible categories. The source mute and holder claim still belong to Phase 1. The native turn boundary may cover several steers, so it cannot stand in for per-message attribution. This resolves the difference between the normalized registry work cycle and the operator’s message-specific final-reply decision.
