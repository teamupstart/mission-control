# Phase 1 · Written detail and Inbox controls

Give operators a single place to understand Inbox volume and change how much writing they see. Deliver working concise previews for individual entries and concise Report guidance while keeping full conversation answers.

## Entry and boundaries

Mission Control is the sole repository. Read the [root plan](plan.md) and [implementation index](phased-plan.md) first. Start only after planning publication by merge. There is no prior code prerequisite. Recheck the actual owners on the merged branch. Use Node 24 or newer.

Own the preview gate, controls, migration, presentation of each original, and Report style under A5. Keep current filing and read semantics in this change. No new grouping, hold matching, Report association, model calls or automatic-summary control yet.

## Implementation order

1. Add `focused-inbox` as a preview in `src/shared/feature-flag-registry.ts`. Apply the live flag through daemon readers and the dashboard provider. Preserve title-bar and legacy Inbox branches. With the preview off restore existing copy, locations and new-session guidance without erasing preferences. Creation of the preview is separate from later promotion and retirement.
2. Add `inbox.writtenDetail` as a machine preference with Concise and Detailed in `src/shared/protocol.ts`, `src/server/ui-config.ts` and `src/web/lib/uiCache.ts`. Preserve partial updates to neighboring category values. Default only missing values. Register a stable searchable control, access policy, availability and backup domain through `src/shared/settings-controls.ts`, `src/server/session-settings-owners.ts`, `src/server/session-settings-specialized.ts`, `src/server/settings-backups/service.ts` and `src/web/lib/settings-search.ts`. Allow find/get, reserve writes for the operator because report instructions change. Check generic patch and restore routes, not only session tools. No SQLite schema change is needed for JSON defaults.
3. Reuse the existing editors and mutation effects in `src/web/components/InboxSettingsPanel.tsx`, `SpokenReplies.tsx`, `ReportsSettingsPanel.tsx`, `VoiceSettingsPanel.tsx` and `SettingsPage.tsx`. Link from the Inbox header, including legacy mode. Preserve deep links, filters, selected source, focus, scroll and drafts when returning. Make volume controls and effective scope visible first. Distinguish hiding from filing, notification mute from Reply mute and spoken source mute. Explain that a muted Reply can still be stored. Expose blocked prerequisites without turning them on.
4. Preserve `voice.spokenReplies.replyFiling`, `replyScope`, `replyRetentionDays`, current and older saved defaults, mute tables, custom guidance and the one-time `alerts.reportsInInbox` migration. Default to `unspoken`, `voice` and seven days for fresh setups. Keep inherited typed follow-ups and wider scopes. Warn about immediate expiry before shortening retention. Never silently reset a saved `voice-and-cued` or `always`. Test restore and no Voice. Keep the separate speech controls and old category behavior intact.
5. Add a shared safe preview for `ReplyCard.tsx`, `ReportCard.tsx` and the list in `src/web/lib/inbox-split.ts`. Use the root’s two- and five-sentence targets, surface material exceptions and useful references, label overflow and keep full Markdown and attachments a keyboard action away. Do not write compact text back to originals or clip the only accessible version. Retain audio controls, report document viewing, existing truncation notices and open versus read semantics.
6. Extend the guidance view in `src/server/report-guidance.ts` and `src/server/report-routes.ts` with a separate effective style field. In `src/shared/reports.ts` and `src/mcp/server.ts` preserve custom text, fixed progress and decision routing, the 1.5-second fallback and the full 2,000-character editable budget. Only new MCP children receive the changed style. Describe requested results, review-worthy findings and updating the same unread result with `replaces`. Explicit detail requests take priority. No chat or spoken prompt change. Old children and missing style work as before.
7. Document the controls, default flags, access, immediate preview versus future guidance and rollback in the Inbox, Voice, sessions, configuration and feature flag guides. Update search copy about muted reports to reflect the active mode.

## Verification and merge gate

Read `e2e/README.md`. Write failing browser cases first for UI regressions. Exercise actual routes, events and resulting DOM with fake agent binaries, SDK sessions, speech and model runners. No live tokens. Use role and label selectors. Check keyboard operation, accessible names, focus, live announcements, narrow layout, a second window, reconnect, flag on and off, and rollback. Include the new cases in the listed specs or add the new filenames to the focused commands.

```sh
npm run build:state-lock-native
node --test --import ./test/setup-state.mjs --import tsx test/post-report-guidance-mcp.test.ts test/reports-settings-panel.test.ts test/settings-search.test.ts test/session-settings-inventory.test.ts test/settings-backup-coverage.test.ts test/inbox-title-bar.test.ts test/voice-replies-upgrade.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
npm run test:e2e -- reports-noise-controls.spec.ts voice-settings-tabs.spec.ts inbox-title-bar.spec.ts voice-inbox-replies.spec.ts
```

Demonstrate A5 with pristine and restored settings, legacy title-bar off, Voice unavailable, stale saves, disabled flags and new versus running MCP children. Verify control appearance live in two windows. Assert no new provider calls, no altered chat or speech length, complete originals and unchanged counts.

Keep evidence gitignored. Capture focused outcomes and rendered UI for the reviewable pull request. Use the existing build and packaging entry points and leave generated artifacts, release settings and CI unchanged. CI runs full suites. Merge only with this slice operable independently of later work.

## Downstream handoff

Phase 2 can use the live gate, the individual preview and its accessible reason area. Keep UI preference ownership here. Phase 3 reuses the preview in each group. Phase 5 adds its own setting through the same validated paths.

## Cross-phase audit

Compared the root controls and A5 to the index. The preview is the only new flag. The later opt-out is deliberately absent until executable, avoiding a dead setting. No change to Reply IDs, read operations or protected guidance access. Report association in Phase 4 must preserve this style field and startup fallback.
