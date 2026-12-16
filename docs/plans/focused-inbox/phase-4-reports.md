# Phase 4 · Linked Reports and additional details

Let an operator review one Report alongside any extra information from its matching final answer. A Report must never silently consume an actionable caveat, proof link or independent decision.

## Entry and boundaries

Mission Control is the sole repository. Read the [root plan](plan.md) and [implementation index](phased-plan.md) first. Start only after planning publication by merge and the merge of [Phase 3](phase-3-summaries.md). Phase 3 is the sole direct code prerequisite. Recheck the actual owners on the merged branch. Use Node 24 or newer.

Own A4 and the pairing and joint read portion of D1. Phase 2 already protects written fallbacks. Build on Phase 3’s filtered membership, Phase 2’s verified source and Phase 1’s Report guidance. Keep ordinary Reply and Report targeting, question workflows, notification and archive behavior. No summarizer, Report storage expansion for Reply text or rewriting older reports.

## Implementation order

1. Trace `src/server/reports.ts` post, bind, replace and read operations and `src/server/voice-replies.ts` confirmation, `reportBound`, `fileRow`, `openRequestFor` and `reportPosted`. A unique open request within 24 hours is only a candidate. Preserve the Phase 2 guard at all three discard or handling points under `focused-inbox`. Require a verified in-scope final to file a written Reply and verified request correlation to link it. A standalone Report still uses the existing posting authorization and validation even when there is no turn or matching request. Never invent a request, association or Reply for such a Report.
2. Add optional originating request correlation to `post_report` in `src/mcp/server.ts`, its shared input and `src/server/report-routes.ts`. Keep guidance style, legacy children, caller-bound identity checks and operator-only routes. Validate an explicit ID against that caller’s delivered uncancelled request, native conversation, run and 24-hour window, including a final just confirmed. Require a valid explicit ID to link a late post or resolve multiple open candidates. Reject forged or unverifiable associations without revealing other sessions. For an otherwise authorized, valid post, keep the Report standalone. Preserve token, calling session, payload, document and replacement ownership checks. Missing IDs on older clients allow association only when uniquely established, otherwise show separate items. No system notices or unrelated roots. Preserve the Report when nonessential linking fails.
3. Reuse `reports.request_id` where verified and preserve legacy ambiguity with nullable provenance added beside `src/server/db.ts` upgrades. Do not treat a pre-upgrade candidate as proof. Expose a safe validated relation through existing Report and Reply items and stream/snapshot handlers, with no raw binding data. One extra can attach to one visible matching root only. Carry through `replaces` solely when identity and request continue. If a version moves across runs, a second root competes or eligibility changes, separate the original. No copied Reply body or expiry extension in permanent storage.
4. Extend the Phase 3 projection in `src/shared/inbox/fold.ts`. Filter before pairing, then group remaining standalone Replies. A visible pair counts once under Reports. A hidden or read Report releases any still-listed extra back to its normal group. A hidden Reply contributes nothing visible or countable to the Report. Preserve the category-dependent author mute distinction. Pinned unlisted reports never add a counted duplicate. Pass the same result to daemon figures, browser tabs and voice resolution. Update the final membership revision on pairing and unpairing.
5. In `src/web/components/ReportCard.tsx`, `ReplyCard.tsx`, `AttentionInbox.tsx`, `InboxSplitView.tsx`, `src/web/lib/inbox-split.ts` and `report-notification.ts`, surface Additional details and the precise original. Collapse only an exact repeat with Show original. Leave uncertain content intact. Preserve Report order, document and URL actions, first open, history, deep links to latest replacement and independent response targets. Update held or spoken cue destinations when a visible Report supplies the destination. A draft follows the original through reparenting.
6. Keep Mark report read, Report Mark all read, Dismiss, Play, follow-up and Reply actions scoped to their subjects. Add an explicitly labeled joint read for a selected pair. Use the existing operator-protected routes pattern with `parseBody` and validate both IDs, current version, visibility, membership and pending operations. A stale replacement refuses rather than retargeting. Extract owner-level guarded mutations so both changes commit in one transaction before publication. Do not nest current immediately publishing `markRead` calls. Preserve the first read reason. A live event reconstructs the view from the two authoritative sources. If one source is read separately, never clear the other by inference.
7. Update Inbox, Voice and sessions guides. Verify Report history through `src/web/lib/sessionReports.ts`, including sessions no longer live. Turning off the preview restores legacy behavior for new work only. Independent retained extras remain accessible under source rules until handled or expired.

## Verification and merge gate

Read `e2e/README.md`. Write failing browser cases first for UI regressions. Exercise actual routes, events and resulting DOM with fake agent binaries, SDK sessions, speech and model runners. No live tokens. Use role and label selectors. Check keyboard operation, accessible names, focus, live announcements, narrow layout, a second window, reconnect, flag on and off, and rollback. Include the new cases in the listed specs or add the new filenames to the focused commands.

```sh
npm run build:state-lock-native
node --test --import ./test/setup-state.mjs --import tsx test/reports.test.ts test/reports-http.test.ts test/reports-reply.test.ts test/reports-follow-up-http.test.ts test/reports-document-http.test.ts test/post-report-guidance-mcp.test.ts test/voice-reply-filing.test.ts test/inbox-split.test.ts test/inbox-figures.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
npm run test:e2e -- reports-inbox.spec.ts reports-noise-controls.spec.ts reports-reply.spec.ts reports-document.spec.ts inbox-notifications.spec.ts inbox-report-mark-read-default.spec.ts voice-inbox-replies.spec.ts
```

Prove A4 for both arrival orders, same and different conversation, 24-hour boundary, competing roots, stale references, forged IDs, missing markers, replacements, mute/category combinations, failed joint writes, independent reads, expiry, retries, pinned notifications and away mode. Post an authorized review-worthy Report with no matching request. Assert normal receipt, listing and history, no association and no fabricated Reply. Assert an unauthorized caller is still refused. Repeat the Phase 2 failed-playback caveat case under both policies. Verify one visible pair with the readable original, then hide or read the Report alone and verify the unread caveat reappears in its group. For complete speech without extras, expect only the Report under `unspoken` and an accessible paired original under `always`. Regress A3 and A7. Check unrelated questions, approvals and hidden text never enter an attached item.

Keep evidence gitignored. Capture focused outcomes and rendered UI for the reviewable pull request. Use the existing build and packaging entry points and leave generated artifacts, release settings and CI unchanged. CI runs full suites. Merge only with this slice operable independently of later work.

## Downstream handoff

Phase 5 can consume the post-association standalone member set and its revision. Invalidate enrichment when pairing changes. Never include a Report body, attachment or linked extra in the model input. The local view must work without model support.

## Cross-phase audit

Rechecked the root, index and Phases 1–3. Phase 2 prevents destructive substitution. This phase alone introduces verified pairing and joint reads. Confirmed speech and held proof remain authoritative for their own source only. One updated root may own one visible extra without permanently consuming it. The read transaction extends Phase 3’s guard and preserves ReportManager and ReplyManager ownership.
