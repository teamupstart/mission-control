# Phase 3 · Conversation summaries and unread actions

Replace the visual stack of Replies with one immediately useful local summary per verified session conversation. Preserve every unread original and give each action an unambiguous target.

## Entry and boundaries

Mission Control is the sole repository. Read the [root plan](plan.md) and [implementation index](phased-plan.md) first. Start only after planning publication by merge and the merge of [Phase 2](phase-2-delivery.md). Phase 2 is the sole direct code prerequisite. Recheck the actual owners on the merged branch. Use Node 24 or newer.

Own A3 and A7. Use the `focused-inbox` gate, Phase 1 previews and Phase 2 keys, reason labels and source transitions. Apply the view to existing unread originals only. No new model processing, Report relation or changes to speech completion. No rewriting of historic content.

## Implementation order

1. In `src/shared/inbox/fold.ts` expose a pure projection over the current visible set. Honor categories, legacy visibility, speaker mutes, partial dismissal hydration, state and expiry before grouping. Group the original preserved by Phase 2 even if a Report candidate exists. Verify a failed playback with a Report-bound caveat still exposes the caveat in the session group. Keep the Report separate until Phase 4 removes verified linked extras from standalone membership before partitioning. Combine only sources with the same session and verified opaque conversation key. Isolate uncertain history. Keep requests in filing order with ID tie-breaks. Order cards by oldest unread. Use a stable card key distinct from source action IDs.
2. Build the local view from written originals. Lead with the latest outcome and time, keep previous evidence, unresolved points, source-linked exceptions and conflicting statements explicit. Show individual timestamps and full retained text. Never manufacture resolution from the latest line. A single source can use the compact Phase 1 preview. Older unread inputs are handled locally without backfill. No new durable aggregate table. Keep displayed member IDs separate from mutable selection and from any future generated description.
3. Pass the same visibility and grouping options to `src/server/inbox-figures.ts`, `src/web/App.tsx`, `src/shared/inbox/figures.ts` and `src/web/lib/inbox-title-bar.ts`. Count groups once, Reports once and asks exactly as before. Keep compatibility for the combined `unreadReports` field and change human labels to items to read. Check headless figures and legacy layouts, tab filters, badge, tooltip and accessible names. Keep pending forms, control requests, urgent questions, pipeline and ensemble notices and session backstops independent.
4. Replace the per-source flattening under the gate in `src/web/lib/inbox-split.ts`. Update `src/web/components/AttentionInbox.tsx`, `InboxSplitView.tsx`, `InboxHead.tsx`, `ReplyCard.tsx` and styles together. Use list and member identities for deep links, scroll, drafts and focus. Expose Show N originals, a labeled Mark N read action, member actions, timestamps and a nonintrusive live region. Preserve selection when a new member arrives or the group reorders. Resume focus safely when it empties. No auto-read on expand, audio Play or history access.
5. Add the proposed `POST /api/voice/replies/read-batch` with preview and existing Reply gates, loopback and operator checks in `src/server/voice-replies-routes.ts`. Use `parseBody`, strict shared schema, explicit distinct request IDs, opaque group key and a bounded snapshot token for that captured subset. Recompute server-side from stable captured identities and action versions. Validate the named subset rather than demanding the whole live group stay identical. Never derive the write set from a group lookup. Fresh arrivals must survive. Treat already cleared rows idempotently. Refuse changed identities, hidden, expired or newly protected targets and require refresh. Apply at most 1,000 per transaction in `ReplyManager`. Emit after commit via existing source events. Show partial failure and retry outstanding captured IDs only. Preserve the 403/404 distinction and reject malformed requests without side effects.
6. Connect `src/web/lib/api.ts` and `src/web/useEventStream.ts` to refresh from the authoritative state. Check `src/server/routes.ts` mark-read targeting and `src/web/lib/voice-inbox.ts`. Keep Cmd+Enter and spoken singular actions tied to one visible original. On ambiguity require explicit selection. Keep reply drafts keyed to source ID across updates. Prevent a bulk clear racing an accepted send or held follow-up. Keep an unopened fourth item, a refused send and failed dispatch retry visible. Verify a replacement resident cannot silently receive an old draft. Use `src/web/lib/transcript-history.ts` only for existing user-directed navigation. Offer the stored copy and a precise unavailable or truncation state on missing history.
7. Test reset via `resetSession`, durable eviction via `session_remove`, transient exited state, genuine resume, fork, multiple agents with one name, restarted resident, opt-out from visibility and reconnect. Invalidate group view caches even if a member vanishes during composition. Update the Inbox, sessions and UI guides with read scope and keyboard behavior.

## Verification and merge gate

Read `e2e/README.md`. Write failing browser cases first for UI regressions. Exercise actual routes, events and resulting DOM with fake agent binaries, SDK sessions, speech and model runners. No live tokens. Use role and label selectors. Check keyboard operation, accessible names, focus, live announcements, narrow layout, a second window, reconnect, flag on and off, and rollback. Include the new cases in the listed specs or add the new filenames to the focused commands.

```sh
npm run build:state-lock-native
node --test --import ./test/setup-state.mjs --import tsx test/inbox-rules-fold.test.ts test/inbox-figures.test.ts test/inbox-split.test.ts test/inbox-title-bar.test.ts test/voice-inbox-actions.test.ts test/voice-reply-routes.test.ts test/voice-reply-answers.test.ts test/voice-reply-follow-up-http.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
npm run test:e2e -- inbox-split.spec.ts inbox-title-bar.spec.ts inbox-daemon-figures.spec.ts voice-inbox-actions.spec.ts voice-inbox-replies.spec.ts voice-inbox-replies-answer.spec.ts
```

Prove the root A3 and A7 examples, including three originals counted once, a concurrent fourth, a 1,001-item partial batch, stale token refusal and each read by another window. Test per-original follow-up and audio, speech-disabled access, zoom and selection stability. Compare preview-off behavior to the old fold.

Keep evidence gitignored. Capture focused outcomes and rendered UI for the reviewable pull request. Use the existing build and packaging entry points and leave generated artifacts, release settings and CI unchanged. CI runs full suites. Merge only with this slice operable independently of later work.

## Downstream handoff

Phase 4 may pair eligible extras before this projection. Phase 5 must use exactly the final visible standalone membership. Keep the local preview usable independently of both phases and never read a Reply through a generated summary.

## Cross-phase audit

Rechecked the root, index and Phases 1–2. The earlier conversation identity is the sole grouping source. A held completion removes only its member. Follow-up retries and accepted sends retain their owner. This phase adds no second history or expiry clock. Future joint actions must use the same post-commit and snapshot disciplines.
