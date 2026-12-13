# Achievements Phase 4: Page, glyph and settings

Read first: `docs/plans/achievements/plan.md`, `docs/plans/achievements/phased-plan.md`, `docs/plans/achievements/phase-1-core.md`, and the UI plan `docs/plans/achievements-ui/plan.md` (component inventory rows 1 to 8 and 15 to 18, the state matrix, the copy deck, the reuse list, Skins, and Accessibility and motion).

**Match the chosen mockup:** `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/career-track.html`. Open it and its views Page, View opens, Navigation, Settings, Display: hide glyph, Settings (preview) and All states. The renders are in `shots/career-track-*.png` beside it, and the catalogue copy in `_gen/data.mjs`. The mockup is git-ignored and exists only in that worktree, so nothing here depends on it: the committed specification is `plan.md` and the UI plan (its Layout section, component inventory, state matrix and copy deck), and the durable visual reference is the screenshots of every view attached to pull request #2025. If the path does not resolve, use those and proceed; do not stop or guess.

## Outcome

With the flag on, a ✦ glyph in the title bar's tools cluster opens `#/achievements`: the Career track page. It shows the level track, the next stop, the ladders and every available achievement, locked or unlocked, updating live. Settings has an Achievements category. Settings > Display > Title bar can hide the glyph. The palette lists the page. With the flag off, none of it renders.

## Entry criteria

Phase 1 has merged. Direct prerequisite: Phase 1.

## Scope

1. **Glyph.** A new `OPTIONAL_ITEMS` entry with id `achievements` in `src/shared/topbar-items-settings.ts`. It renders in `src/web/components/Topbar.tsx` as a `ghost-btn glyph-btn` before the ⚙ gear, wrapped in `Tooltip` ("Achievements"). It is tinted with `--working` while the page is open and carries no level, count or dot. It renders only while the flag is on, `achievementsEnabled` is true, and `isTopbarItemShown` allows it. The Display > Title bar checklist (`TopbarPanel.tsx`) lists it only while achievements are available, with the description from the UI plan's row 15b.
2. **Route.** Add `{ page: "achievements", item?: string }` to `MissionRoute` in `src/web/workflows/useWorkflowRoute.ts`. Parse `#/achievements` and `#/achievements?item=<key>`, and serialise it with an explicit case in `missionRouteHash` (the unguarded tail would otherwise write `#/ensembles`). Gate the page live on the flag, not in the parser.
3. **Page.** `src/web/achievements/AchievementsPage.tsx` in the `AppPageShell` slot, using the `ExecutionPage` frame classes. It shows:
   - The header: "Your track", with the level and the "n of m earned" count of available unlocks.
   - `LevelTrack` and `NextStopPanel`, both exported so Phase 5's dialogs can reuse a compact `LevelTrack`.
   - `LadderCard`s, with log-spaced tick rails and ◆ on gating tiers.
   - Group sections with `AchievementItem` rows and `AchievementEmblem`s; task-kind emblems reuse `TaskKindIcon` shapes in the achievement tone.
   - Dates: "Before <date>" for backfilled unlocks, "Just now" or the day for live ones.
   - For Call sign and Speak up, the turn-on-Voice how-to while the `voice` flag is off.
   - First pipeline hidden while the integration is not offered.

   With `?item=<key>` the page scrolls to the item, which glows once and settles (the binding UI decision in `plan.md`; it supersedes the UI plan's "glows twice"); reduced motion gets a static highlight. While `achievementsEnabled` is false it shows the off empty state, whose text links to Settings > Achievements.

   **Copy that supersedes the UI plan's copy deck.**
   - The Discovery group blurb reads "Each one teaches a feature. Some count only your own action; the how-to says which.", because under option B some discovery achievements count any dispatcher.
   - The header count is computed from the available unlocks; it is never a fixed "of 64".
   - Each level station lists the gates in `plan.md`, not the UI plan's draft gates.
4. **Settings > Achievements.** A `SETTINGS_CATEGORIES` entry in `src/shared/settings-registry.ts`: id `achievements`, icon ✦, group Sessions, scope machine, `flag: ACHIEVEMENTS_FLAG_ID`. It needs a `renderCategory` case and a panel showing the blurb, a "Where to find them" note with a link that opens `#/achievements`, and the chime row ("Play a chime when you unlock something", with ♪ Hear it). Reclassify `achievementsEnabled` and `achievementsChime` from `operational` to `setting` in `uiFields` and remove Phase 1's temporary inventory dispositions in the same change (contract 7).

   During the preview stage, a note points to the Feature flags row in place of the Show achievements switch. The switch row renders when the flag's stage is `default-on`, so promotion needs no UI change.

   Follow the setting onboarding contract in `CONTRIBUTING.md`:
   - control entries `achievements/show` and `achievements/chime` in `src/shared/settings-controls.ts`;
   - owner descriptors bound with `uiField` in `src/server/session-settings-owners.ts`, which `mission_settings` may list (decision R2);
   - `docs/session-settings-inventory.md`, plus the inventory, typed-owner and MCP settings tests.
5. **Experience telemetry exemption (contract 8).** The route effect in `src/web/App.tsx` that calls `featureVisit` skips `route.page === "achievements"`, as it skips `voice-card`. The Settings > Achievements category and the palette's Achievements row send no `featureVisit` or `featureAction`. A unit test covers all three.
6. **Palette.** An "Achievements" page row (glyph ✦) in `src/web/lib/palette-index.ts`. It appears only while the flag is on and `achievementsEnabled` is true, so `pageProvider` rows read the stores.
7. **Chime kinds.** `achievement` (a short rising two-note figure) and `achievement-level` (a little longer) in `src/web/lib/chime.ts`, distinct from the voice routing chime. They keep the rate limit and the `unlockAudio()` gesture rule. Hear it plays `achievement`.
8. **Tokens and skins.**
   - Alias `--achievement: var(--find)` once in `:root` (`src/web/styles.css`).
   - Use the gold for fills, borders and emblems, and keep body text in `--fg` and `--muted`.
   - On Daylight and Paper, any gold text uses a darker mix that meets WCAG AA (4.5:1).
   - Verify every surface in Default, Daylight, Paper, Blueprint and Neon Dusk.
9. **Docs.** A "Page and settings" section in `docs/achievements.md`; a note in `docs/feature-flags.md` listing what the flag gates.

**Non-goals:** celebrations, dialogs, the Away digest (Phase 5), new unlock sources (Phases 2 and 3), and flag promotion.

## Repository findings

`OPTIONAL_ITEMS` is not a page segment, so the four page-segment guards in `.agents/memory/topbar-page-segment-guards.md` are not tripped, but the glyph adds about 38px to the title bar. `settingsCategoryAvailable` is the one gate for rail, page, search and palette. Every interactive element is checked by `test/tooltip-coverage.test.ts`. Specs select by role and label and never use test ids.

## Tests and verification

- **Unit:** route parse and serialise round trip, including `?item=`; palette gating; glyph visibility matrix (flag, off switch, Display toggle); the experience telemetry exemption; settings registry and inventory tests; tooltip coverage; the agent-invisibility test with the glyph's Display row now present.
- **`e2e/specs/achievements-page.spec.ts`,** with fake agent fixtures, the flag overridden on, and records or unlocks seeded through `e2e/fixtures/daemon-db.ts` (seeded unlocks go in a `celebrated` batch row, contract 6):
  - The glyph opens the page, with the level, track, ladders and groups.
  - A locked item shows its how-to text.
  - Completing a chat task through the public route flips First chat to unlocked without a reload.
  - `#/achievements?item=first-chat` scrolls to and highlights the item.
  - Unchecking the glyph in Settings > Display hides it and the palette still opens the page.
  - The Settings category shows the preview note and the chime row, and Hear it is a button.
  - With `achievementsEnabled` false: the off empty state shows, and the glyph and palette row are absent.
  - With the flag off: no glyph, no route, no category, no palette row.
  - In each of the five skins, the page renders and the item text keeps contrast.
- **Re-run** `e2e/specs/topbar-one-row.spec.ts` and `e2e/specs/feature-flags.spec.ts`.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, `npm run test:e2e` for these specs.
- Attach screenshots of the page in the five skins to the pull request; do not commit them.

## Merge and exit criteria

All of the above pass. The page matches the mockup's Page, View opens, Navigation, Settings and Display views (or, where it does not resolve, the UI plan's Layout section and the #2025 screenshots) in the Default skin, and reads correctly in the other four.

## Downstream handoff

Phase 5 relies on:
- the route and `?item=` behaviour;
- the exported `LevelTrack`;
- the chime kinds and the `achievementsChime` setting row;
- the glyph's existence (no celebration UI lives in the glyph).

Keep those names stable.

## Cross-phase audit

- Runs concurrently with Phases 2 and 3. Unlocks from their sources appear here with no change, because the page renders whatever the store holds.
- It shares `src/web/App.tsx` with Phase 3 (the tour signal) at different places.
- It adds no `ServerEvent`.
