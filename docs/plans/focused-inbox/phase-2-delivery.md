# Phase 2 · Verified speech and held playback

Prevent redundant written reminders after complete speech while making failure, interruption and uncertain delivery safe. Keep each original addressable and make a later held playback authoritative only for the one proven match.

## Entry and boundaries

Mission Control is the sole repository. Read the [root plan](plan.md) and [implementation index](phased-plan.md) first. Start only after planning publication by merge and the merge of [Phase 1](phase-1-controls.md). Phase 1 is the sole direct code prerequisite. Recheck the actual owners on the merged branch. Use Node 24 or newer.

Own A1 and A2. Inherit the live `focused-inbox` gate, individual previews and preserved preferences. Own the D1 fallback preservation guard now. Keep legacy Report substitution only with `focused-inbox` off. Phase 4 owns verified Report pairing and joint reads. No grouping, batch reads, backfill, new audio storage or AI. Preserve ordinary Reply Play as a non-reading action.

## Implementation order

1. Trace `scanWrittenReplies` and `admitWrittenAnswer` in `src/server/index.ts`, `src/server/voice/direct-answer-records.ts` and `direct-answer-playback.ts`. Keep verified request, caller and native turn checks. Neither proposal nor receipt alone confirms delivery. Preserve single-input unstaged fallback, ambiguity rejection, work classification, start, completion, renewal and cancellation.
2. In `src/server/db.ts` add nullable Reply identity, coverage, original policy, proof references and bounded reason fields beside their migration. Extend existing owner types in `src/shared/voice-replies.ts`. Reuse existing delivery diagnostics for outcomes without retained rows. Never retain discarded words for an audit trail. Record conversation identity from verified session, native binding, resident run and episode at the final. Keep raw `caller_identity` private. The registry tuple includes mutable fields such as PID and cwd. Issue a stable opaque key only for proven continuity. Resolve legacy unread sources locally where possible without scanning transcripts or rewriting history. Unknowns get per-request keys. Split on reset, fork, new task/run or uncertain rebind. Test actual resumes and transfers.
3. Align request generation, parser variants, Zod tool description and coverage guidance in `src/shared/voice-direct-answers.ts`, `src/server/voice/direct-answer-policy.ts`, `conversation-answer.ts` and `src/mcp/server.ts`. Keep old markers readable and normal final text unrestricted. Conversation mode must attest the same validated spoken paragraph. Strip only validated transport markup when checking prose. A grant or takeover never spills into ordinary playback.
4. Extend the shared coverage predicate and the filing callbacks in `src/server/voice-replies.ts`. Use the entire verified final before the 64 KiB copy limit. Follow the root veto and completion matrix. Reject mismatched staging, generic cues, incomplete long versions, material written evidence, contradictions and uncertain paraphrases. Limit exemptions to proven incidental formatting, with linear-time matching. Apply the same decision to destination wording. Recheck scope, category visibility and mutes at handoff. Keep deadlines, generations, disabled-state cleanup and start-up recovery idempotent. A failed write needs a safe reason and bounded retry without promising a nonexistent Inbox item. Under the preview, bypass both `reportBound` discard checks in `track` and `fileRow`, including recovery, and prevent `reportPosted` from handling a filed Reply solely because `src/server/reports.ts` bound a Report. Keep the candidate binding for later correlation. Preserve scope, identity and expiry checks. A Report alone never creates a Reply. Independent entries are acceptable until Phase 4.
5. Extend the announcement hooks in `src/server/voice/speech.ts`, `conversation.ts` and `state.ts` and the held owner in `call-holds.ts` in that directory. On hold, file immediately. Bind only a verified exact final to its held ID with a private request reference, identity, version, full coverage verdict and fingerprint of the actual render. Never correlate by name, title or text alone. The held path accepts a bounded short line. Preserve that constraint. Unsupported parts, over-budget render, changed words, source mute or nonadmission retain written fallback. No new proof field belongs in `HeldLine` sent to the browser.
6. Use the held player’s finished callback after successful completion, including Play all. Require original and current `unspoken`, live generation, unexpired filed state, exact proof, complete version and no active follow-up or send conflict. Use one guarded owner transition and a distinct handled reason. Emit removal after persistence. Duplicate, stale, failed or unprovable completion leaves text alone. Clearing, marking audio read, evicting and ordinary Play are never evidence. Handle crash gaps conservatively. Old holds stay playable without authority. Clear proof at either source’s expiry, on hold removal and preview invalidation. Leave queue cap, secure deletion, WAL cleanup, recovery point caveat and independent history lifetimes intact.
7. Update `src/shared/types.ts` or the existing Reply wire item, `src/server/registry.ts`, `src/web/useEventStream.ts`, `ReplyCard.tsx` and Inbox draft ownership together. Deliver only opaque keys and safe reason labels. Preserve a draft whose source vanishes without silently selecting another send target. Reuse the outbox and `src/server/follow-ups.ts` state machine. Existing source events remain valid with missing optional fields. Update Voice and Inbox guides, including listener limitations and rollback.

## Verification and merge gate

Read `e2e/README.md`. Write failing browser cases first for UI regressions. Exercise actual routes, events and resulting DOM with fake agent binaries, SDK sessions, speech and model runners. No live tokens. Use role and label selectors. Check keyboard operation, accessible names, focus, live announcements, narrow layout, a second window, reconnect, flag on and off, and rollback. Include the new cases in the listed specs or add the new filenames to the focused commands.

```sh
npm run build:state-lock-native
node --test --import ./test/setup-state.mjs --import tsx test/voice-replies.test.ts test/voice-reply-filing.test.ts test/voice-replies-upgrade.test.ts test/voice-call-hold-direct-answers.test.ts test/voice-call-holds.test.ts test/voice-call-hold-http.test.ts test/voice-answer-length-finals.test.ts test/voice-conversation.test.ts test/voice-speech-parts.test.ts test/voice-reply-answers.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
npm run test:e2e -- voice-call-hold.spec.ts voice-conversation.spec.ts voice-answer-length.spec.ts voice-inbox-replies.spec.ts voice-spoken-receipt.spec.ts
```

Show A1–A2 across every root delivery outcome with fake clocks, old schema, both policies, matching and mismatched replays, multiple windows, damaged proof, listener failures, mid-line policy changes, recovery and active drafts. Inspect diagnostic payloads for content. For each verified in-scope final under `unspoken`, expect zero unread Replies after proven complete speech and exactly one written fallback after incomplete, failed or held playback. Only proven complete held replay may automatically clear that fallback. Under `always` (Every reply), expect exactly one original for every such final, including after complete speech or held replay. Assert zero collateral reads. Test a Report bound before a verified final adds a material caveat and synthesis fails. Under both policies the same unread request ID and caveat must survive binding, retry and restart. Also bind while awaiting playback and after filing. Check preview-off legacy substitution separately. Phase 4 repeats these cases with the paired display.

Keep evidence gitignored. Capture focused outcomes and rendered UI for the reviewable pull request. Use the existing build and packaging entry points and leave generated artifacts, release settings and CI unchanged. CI runs full suites. Merge only with this slice operable independently of later work.

## Downstream handoff

Phase 3 consumes the opaque grouping key, immutable IDs, removal callbacks and draft protection. Its read transaction will extend the guarded owner transition. Phase 3 must receive the retained original even with a bound Report. Phase 4 adds association and joint reads without weakening this guard or adding a second writer.

## Cross-phase audit

Rechecked the root filing matrix, index and Phase 1. This phase owns the D5 exception and O1 refinement exclusively. D1 preservation starts here, before grouping. Only D1 pairing and joint reads wait for Phase 4. Individual preview controls survive uncoupled audio state. The private fingerprint is bounded by source lifetime and gives Phase 5 no right to reuse spoken words.
