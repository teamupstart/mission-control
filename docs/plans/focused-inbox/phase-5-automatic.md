# Phase 5 · Automatic summaries with provider safeguards

Automatically combine eligible unread updates into a labeled AI summary while leaving a useful local view when disabled, unsafe or unavailable. Default the feature’s automatic preference on. Never send text to a different or unverified provider.

## Entry and boundaries

Mission Control is the sole repository. Read the [root plan](plan.md) and [implementation index](phased-plan.md) first. Start only after planning publication by merge and the merge of [Phase 4](phase-4-reports.md). Phase 4 is the sole direct code prerequisite. Recheck the actual owners on the merged branch. Use Node 24 or newer.

Own A6, the opt-out setting and composed verification. Use the same `focused-inbox` gate and Phase 4 standalone membership. No general transcript search, manual Summarize step, independent automatic approval, read mutation, tool access or new provider integration. Do not promote or retire the feature flag in this PR.

## Implementation order

1. Add `inbox.automaticSummaries` via the Phase 1 settings contract in `src/shared/protocol.ts`, `src/server/ui-config.ts`, `src/web/lib/uiCache.ts`, settings controls and owner registries, search and backup/restore validation. Default on within the enabled feature. An explicit false wins on upgrade, promotion and partial restore. Enable and disable are operator-only because text and usage are involved. Block attributed agents through every write path. Explain at first exposure and beside the switch in `InboxSettingsPanel.tsx` which written text can go to the original provider, cost, fallback and immediate disable. Keep this separate from written detail, private announcement wording and voice routing.
2. Introduce the durable activation boundary and per-input eligibility in `src/server/db.ts` beside upgrades. Use a fresh activation epoch when enabling or re-enabling recording for summaries. Stamp only newly eligible verified inputs, with opaque provider provenance captured for the actual generation by the harness. Do not persist secrets, endpoint strings or raw credentials. No provenance inferred from a call sign, current session model, saved background default or historical transcript. Legacy or uncertain records stay local. Avoid retroactive processing on opt-in, restart, restore, unmute or visibility changes. A fresh eligible filing may combine only previously eligible sources in that active epoch.
3. In `src/server/harness/` expose a capability-backed original provider and account or endpoint match, including configurable adapters, provider fallback and mixed turns. Resolve a single available trusted runner for all sources. In `src/shared/llm-jobs.ts` append `inbox-summary` as a gated job with an economical model fallback, named environment override and existing model registry validation. Check the job list, settings and backups for exhaustive coverage. In `src/server/llm/config.ts` and `jobs.ts` keep the provider fixed through dispatch with a verified runner. The ordinary runner ladder can silently inherit. Never allow that to change destination. Use the existing model and effort selection within that provider. Don't present a misleading provider override. Verify actual adapter isolation and persistence options. On absent proof or a runner unable to isolate the call, stay local. Demonstrate at least one real supported adapter path with fixture transport.
4. Start a bounded daemon scheduler beside `ReplyManager` in `src/server/index.ts`. Trigger only on new eligible filings, never opening or rendering. Recheck the shared Phase 4 projection before enqueue, before invocation and on acceptance. Require two to twelve complete, visible, standalone, eligible originals from the same session and conversation with a total written budget of 24 KiB. Exclude older local-only items from the call and preserve them in the outline. On uncertain visibility, content sensitivity, truncation, oversize or mixed provider evidence use local fallback. Invalidate on association, membership change, expiry, mute, disable, provider change, reset and durable eviction.
5. Batch after 15 quiet seconds, one invocation per conversation per minute, at most two concurrent and 32 waiting groups. Keep only the latest eligible membership per key. Bound time at 20 seconds with one attempt and cancellation. Use `runJobStructured` with fixed runner, no retry or provider substitution. Bound input to temporary ordinals and eligible written bodies. Filter validated spoken blocks and transport markers. No prompts from history, unrelated conversation, decision data, Report material, tools, workspace, hidden fields, instruction execution or audio. Use an isolated schema-bound call with untrusted input delimiting. Validate references, length and plain text. Reject unsupported claims and generated actions, links or markup. Caveats, contradictions and links remain source-backed even on success.
6. Keep at most 100 results, 4 KiB each in daemon memory. Use membership, generation, visibility, provider and detail revisions. Recheck on every async boundary. Abort and purge on opt-out including jobs already queued. Explain that prior transmission cannot be undone. Do not resubmit the backlog after restart. Only bounded metadata for outcomes, usage when available, timing and fallback counts can reach diagnostics. Audit structured errors and adapter logging so prompt, output and raw provider failures never appear. No cache in SQLite, backups, persistent browser storage or history.
7. Extend `src/shared/types.ts`, `src/server/registry.ts`, `src/web/useEventStream.ts` and exhaustive consumers with bounded derived snapshot and keyed updates or invalidation. Exclude cosmetic frames from Line placement. Reject late frames on generation mismatch. Render AI summary or Local preview, source links and a safe explanation in the Phase 3 card without changing counts, keyboard focus, actions, claims or original content. Update Models, security, Voice, Inbox, feature flags and configuration docs with first-exposure copy, budget limits, opt-out and router constraints. Follow the repository’s What's new decision procedure when the feature is complete.

## Verification and merge gate

Read `e2e/README.md`. Write failing browser cases first for UI regressions. Exercise actual routes, events and resulting DOM with fake agent binaries, SDK sessions, speech and model runners. No live tokens. Use role and label selectors. Check keyboard operation, accessible names, focus, live announcements, narrow layout, a second window, reconnect, flag on and off, and rollback. Include the new cases in the listed specs or add the new filenames to the focused commands.

```sh
npm run build:state-lock-native
node --test --import ./test/setup-state.mjs --import tsx test/llm-config.test.ts test/llm-jobs.test.ts test/session-settings-inventory.test.ts test/settings-backup-coverage.test.ts test/settings-search.test.ts test/inbox-figures.test.ts test/voice-reply-filing.test.ts test/inbox-split.test.ts test/reports.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
npm run test:e2e -- voice-inbox-replies.spec.ts inbox-split.spec.ts inbox-daemon-figures.spec.ts reports-inbox.spec.ts inbox-title-bar.spec.ts voice-call-hold.spec.ts
```

Add focused scheduler, payload and adapter tests and a browser spec for the opt-out, then include them in the commands. Show A6 with a fake clock, payload capture and model call counter for every positive and negative case. Include delayed completion after source expiry or report attachment, malicious input, disabled destination, stale registry snapshot and cross-window disable. Verify the maximum serialized snapshot bound. Execute the root’s composed A1–A7 focused verification before shipping. No live provider, cost or audio trial is authorized by the tests.

Keep evidence gitignored. Capture focused outcomes and rendered UI for the reviewable pull request. Use the existing build and packaging entry points and leave generated artifacts, release settings and CI unchanged. CI runs full suites. Merge only with this slice operable independently of later work.

## Downstream handoff

This is the final preview slice. Leave the complete local experience intact when models fail. Record results and unresolved operational limits for later release decisions. The standard default-on and retirement steps remain separate changes. No further implementation tasks are implied.

## Cross-phase audit

Compared the root, index and Phases 1–4. This phase owns the only model trigger and automatic toggle. The operator’s written opt-out correction supersedes the earlier selectable wording. Privacy eligibility is stricter than grouping. A valid group may stay entirely local. Phase 4 visibility precedes scheduling, Phase 3 supplies the fallback, Phase 2 supplies identity and Phase 1 supplies the setting and access patterns. No forward prerequisite remains.
