# Achievements UI component plan

This plan covers the UI components for the Achievements feature: surfaces, states, copy, reuse and the chosen mockup direction. It is planning only. It feeds the **Achievements phased plan** task, which decides phase boundaries and builds the UI.

- **Source spec:** Claude Doc "Feature request: Achievements" (rev 14, read 2026-12-05). This plan's scope is its section "Follow-up task: achievements UI mockups". Its "Adopted decisions" table is binding requirements here.
- **Repository read at:** `main` at `c577157b3`.
- **Chosen direction:** **C · Career track**, placed behind a **✦ glyph in the title bar's tools cluster** (placement 2).

## Chosen mockups (absolute paths)

`docs/mockups/` is git-ignored, and this planning task may commit only plan files, so the mockup HTML exists only in this planning worktree. A phase task in another checkout or on another machine cannot open it. Nothing below depends on it:

- **This plan is the specification.** The Layout section, the component inventory, the state matrix and the copy deck record everything the mockups show. The mockups add no requirement that is not written here.
- **Screenshots of every view** are attached to [pull request #2025](https://github.com/teamupstart/mission-control/pull/2025). Its description has the page, the unlock ribbon, the level-up dialog and Display › Title bar. [A comment](https://github.com/teamupstart/mission-control/pull/2025#issuecomment-7450917716) has the rest: all states, the gating tier, the backfill summary and the page it opens, the page opened from View, the Away digest, navigation, and Settings both after default-on and during the preview.

The absolute paths below are a convenience while the planning worktree exists. If the Achievements phased plan task runs while they exist, it may read them and carry what it wants into its own phase files. No phase may depend on them.

| File | What it is |
| --- | --- |
| `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/career-track.html` | **The chosen direction**, already updated for the chosen placement and the note about Voice and Inbox. A switcher across the top covers every surface: Page, the page as opened from View, Unlock, Gating tier, Level up, Backfill and the page it opens, Away digest, Navigation, Settings, **Display: hide glyph**, Settings during the preview, and All states. |
| `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/navigation.html` | The five placements compared. Placement 2 was chosen. |
| `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/_gen/` | The generator. `data.mjs` holds the draft catalogue and sample state, `base.mjs` the shared chrome, `career-track.mjs` the chosen direction. Regenerate with `node run.mjs career-track` from that folder. |
| `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/shots/` | PNG renders of each view, `career-track-*.png`, for quick reference. |
| `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/ledger.html`, `.../cabinet.html` | The directions not chosen, A · Ledger and B · Cabinet. Kept for reference only. |

The mockups are CSS-only. They use the Default skin's real token values and the draft catalogue and level names verbatim. Each view is picked with a radio button, and its animations replay when the view is shown again.

## Recorded decisions

The operator answered these through Mission Control decision forms on 2026-12-05.

| # | Question | Answer |
| --- | --- | --- |
| 1 | Where should the page live? | Let each direction propose a placement, and show five placement options. Final pick: **placement 2, a ✦ glyph in the title bar's tools cluster.** |
| 2 | How should the three directions differ? | By expressiveness: a dense ledger, a badge cabinet, and a career track built around the levels. |
| 3 | How loud may a level-up be? | A centred dialog you dismiss is allowed for a level-up. An ordinary unlock never interrupts. |
| 4 | Imagery | Monochrome glyph emblems drawn from skin tokens, in the style of the app's ▦ ⌗ ▷ ⌖. |
| 5 | Copy tone | Plain and warm. Say what was done, add one short line of congratulations, and avoid piles of exclamation marks. |
| 6 | Yegge's levels in the level display | Only Yegge 5 to 8, mapped to Mission Control levels 1 to 4. |
| 7 | Where the Settings controls live | A new **Achievements** category in the settings rail. |
| 8 | Which skins the mockups show | Default only. The implementation must still verify all five skins (see Skins). |
| 9 | Catalogue names in the mockups | The draft catalogue and level names verbatim, marked as a draft. |
| 10 | Mockup form | One interactive file per direction, plus a sheet showing every state. |
| 11 | Mockup direction | **C · Career track.** |
| 12 | Note given with the pick | "We don't [need] to mention preview features for voice or inbox, they will ship with this." Voice and Inbox achievements (Read the report, Unstuck, Call sign, Speak up, Archivist) carry **no preview tag** and are never hidden. Gating applies only to the pipeline integration (First pipeline) and to any future achievement whose feature is behind a preview flag. |
| 13 | Message during planning | "The achievements glyph should be disablable in display settings." The ✦ glyph is an optional title-bar item with its own checkbox in **Settings › Display › Title bar** (`display/topbar`). Hiding it leaves achievements on; the page stays reachable from the palette, celebrations and Settings › Achievements. |
| 14 | What should happen after this plan is finalized? | First review (revision 1): **Create phased implementation plan**, with the final bundle approved. Asked how to resolve the overlap with the existing Achievements phased plan task, the operator chose **Leave phasing to the Achievements phased plan task**. No phases or tasks are created from this plan; that task folds it into one dependency graph for the whole feature, backend and UI together. |

## Rules every surface must respect (from the spec)

- **In the app only.** No macOS notification, ever.
- **Never over voice.** A celebration waits while a spoken reply plays or push-to-talk is held. When both are clear, it plays. Several unlocks that pile up arrive as **one** celebration, led by the biggest: a level beats a tier, and a tier beats a one-off.
- **Away mode.** Nothing celebrates while away. Unlocks appear as lines in the existing *While you were away* card, and no further celebration follows it.
- **No secret achievements.** Every locked achievement shows exactly how to unlock it.
- **Gated features.** An achievement whose feature is behind a preview flag, or an integration that is not offered, appears only while that feature is available. No level depends on it.
- **The level never appears in persistent chrome.** The title-bar glyph, and any other surface that stays on screen, carries no level, count or dot. The spec's "The level shows only on the achievements page" is about sharing, and this is what it means for the UI: the page holds the full level display. Celebrations (the ribbon's mini track, the level-up dialog, the backfill and back-on summaries) and the Away digest may show the level, because they report a change at the moment it happens.
- **Demo mode and guided tours** count nothing and celebrate nothing. The one exception is Tour guide, which unlocks when any tour finishes.
- **Agents see nothing** about achievements.
- **Preview flag.** While the Achievements preview flag is off, nothing on this page renders: no glyph, no route, no Settings category, no palette entry, and no celebrations. Only the flag's row in Settings › Feature flags exists.
- **Off switch.** It exists once achievements are on by default. Off hides every surface while tracking continues. Turned back on, everything earned meanwhile arrives as **one** summary.

## Surfaces and navigation

```mermaid
flowchart LR
  G["✦ title-bar glyph"] --> P["#/achievements page"]
  Pal["Palette: Achievements"] --> P
  S["Settings › Achievements: link"] --> P
  R["Unlock ribbon: View on your track"] -->|"scrolls to the item, which glows once"| P
  L["Level-up dialog: View your track"] --> P
  B["Backfill summary: See your track"] --> P
  A["Away digest: Open achievements"] --> P
```

## Layout

This records the chosen mockup's layout in words, so no phase depends on the mockup file. The screenshots on pull request #2025 show the same views.

- **Page (`#/achievements`).** It uses the standard page frame.
  - **Header:** the eyebrow "Achievements", the heading "Your track" and the blurb on one line, with a "Draft catalogue" chip until the catalogue is final.
  - **Track card:** full width, with five equal columns, one station per level. Each station has a 40px numbered circle on a horizontal rail, the level name, its Yegge line, and below them the gate checklist: one chip per gate, and a ladder gate shows `value/tier` on the right. The caption is centred under the stations.
  - **Next stop panel:** full width with a gold-tinted border. A 200px label column ("Next stop", "3 · Fleet", the Yegge line) is followed by one card per gate.
  - **Body:** two columns. A 380px Ladders column is on the left. The groups are on the right, in the order First time, Discovery, Craft. Each group has a header row with its name on the left and "n of m" on the right, then its one-line blurb, then a two-column list of items.
- **Item:** a 30px emblem square; the name with its tags (`◆ Level n`, or a gated feature tag); one line of text; and a small mono caps date line ("3 Dec", "Before 28 Nov", "Just now", "Locked"). A locked item has a dashed border and a dimmed emblem. An item a level needs has a gold border.
- **Ladder card:** the emblem, name and what it counts on the left, and `value / next` on the right. Below them is the tick rail: a log-spaced bar with a labelled tick per tier, and `◆` after each tier a level needs.
- **Unlock ribbon:** one row across the full content width, directly under the title bar. From the left: the emblem, then the eyebrow above "name · text". On the right: the mini track (five small numbered circles joined by short lines, with the current level filled), "♪ chime", **View on your track**, and ✕. A gold bar along the bottom edge drains over 7 s.
- **Level-up dialog:** centred, 860px wide.
  - **Head:** "Level up" and ✕.
  - **Body, in order:** a centred eyebrow, the level name in large type and one sentence; the compact track (circles, names and Yegge lines, with no gate chips); the "Next stop" label over a row of gate cards; and the "Also unlocked" line.
  - **Foot:** a note on the left, and **View your track** and **Close** on the right.
- **Summary dialog (backfill or back on):** 780px wide, with the same shell. It shows a centred headline sentence, the compact track and the breakdown sentence. The foot has **Later** and **See your track**.
- **Away digest:** the level line comes first, on a gold-tinted background. Achievement lines with emblems follow, before the existing task lines. The foot adds **Open achievements** before the existing buttons.
- **Display › Title bar:** the Achievements checkbox sits between Feedback and Alerts, matching the glyph's position before the gear and the bell.

## Component inventory

Each row names the component, what it shows and the states it needs. The next section maps the six inventory states to every surface. Names are working names for the phased plan.

| # | Component | Surface | Shows | States |
| --- | --- | --- | --- | --- |
| 1 | `AchievementsGlyph` | Title bar, tools cluster, before the ⚙ gear | `✦` in a `ghost-btn glyph-btn` with the tooltip "Achievements". No level, count or dot. | shown · active (on the page: `--working` tint, like the gear) · hidden by the operator (unchecked in Settings › Display › Title bar) · not rendered (flag off or achievements off) |
| 2 | Achievements route | `#/achievements`, with an optional item anchor for View links | Page frame with the eyebrow "Achievements", the heading **Your track**, and the blurb "Level 2 of 4 · 29 of 64 earned. Kept on this machine only." | normal · opened from a celebration (scrolled to the item) · achievements off (empty state, below) · flag off (no route; redirect like other gated routes) |
| 3 | `LevelTrack` | Page hero, plus compact copies in the level-up and backfill dialogs | Five stations on a rail: 0 Newcomer ("Below Yegge 5"), 1 Solo · Yegge 5, 2 Squad · Yegge 6, 3 Fleet · Yegge 7, 4 Orchestrator · Yegge 8. Each station has its Yegge line and gate checklist; a ladder gate shows `value/tier`. The rail fills to the current station, plus partial progress. The caption reads "Levels 1 to 4 follow Steve Yegge's levels 5 to 8, the levels about coding agents. A level needs every achievement listed under it." | station done · current (filled gold, halo) · next (dashed gold) · future · gate done or open · top level reached · animated (marker slides to the new station; respects reduced motion) |
| 4 | `NextStopPanel` | Under the track | "Next stop · 3 · Fleet", its Yegge line, and one card per gate with "How:" text and a progress bar for ladder gates ("37 of 50") | gates open or partly met · hidden at level 4 |
| 5 | `LadderCard` | Left column, "Ladders" | Emblem, name, what it counts, `value / next`, and a tick rail (log-spaced) with a tick per tier. `◆` marks a tier a level needs. | not started (0, rail empty) · in progress · complete (all ticks gold; the count keeps going) |
| 6 | `AchievementItem` | Right column; two-column lists per group | Emblem, name, tags, text, and when it was earned. Unlocked rows say what you did, for example "You sent a line comment from the files viewer." Locked rows say how to unlock, for example "How: Send a line comment from the files viewer." The date is a day, "Before 28 Nov" (backfilled), "Just now" or "Locked". | locked (dashed, how-to text in `--fg`) · unlocked · backfilled · just unlocked (glows twice, then settles) · gates a level (gold border, `◆ Level n` tag) · gated feature (its tag, e.g. "Pipeline integration") · hidden (feature unavailable) |
| 7 | Group sections | Page body | First time per task kind (8), Discovery (20) and Craft (3) in the right column; Ladders (6 ladders, 33 tiers) on the left. Each section has a header with "n of m" and the group's one-line rule. | counts update live |
| 8 | `AchievementEmblem` | Everywhere | Monochrome emblem in the achievement tone. Task-kind achievements and ladders reuse the task-kind icon shapes (`TASK_KIND_INFO` / `TaskKindIcon`), drawn in the achievement tone rather than the kind accent. Others use a glyph, e.g. ⟡ ⁂ ⣿ ⊟ ⇲ ⊜ ⁇ ▤ ⤴ @ ◉ ¶ ⚖ ⌗ ⋈ ↻ ◆ ☾ ⌬ ⌖ ✓ ● ◎ ☑ ⑂. | unlocked (tinted fill and border) · locked (dashed outline in `--exited`) |
| 9 | `UnlockRibbon` | Full width, directly under the title bar (`top: var(--topbar-h)`), above content and below modals | Emblem; eyebrow "Achievement unlocked · Discovery" or "Ladder tier · gates level 3"; name, what you did and "Nicely done."; a mini 0–4 track; a ♪ chime marker; **View on your track**; ✕. Dismisses itself after 7 s, with a draining bar. `role="status"`; it never takes focus. | one-off · ladder tier · gating tier ("That's 1 of 2 for Fleet; Ten at once is still needed.") · merged (one ribbon, led by the biggest, "+n more") · held (not drawn) |
| 10 | `LevelUpDialog` | `Overlay` + `.modal`, centred, about 860px | Head "Level up". Body: eyebrow "Level 3 · Yegge level 7", **Fleet**, a sentence of what was done, the compact `LevelTrack` with the marker sliding to the new station, "Next stop · 4 Orchestrator", its gate cards with How text, and "Also unlocked: PRs shipped · 50". Foot: **View your track**, **Close**. | levels 1 to 3 (with next stop) · level 4 ("The highest level for now; more may come if Yegge's later levels fit.") · combined with tiers · held |
| 11 | `AchievementsSummaryDialog` | Same `Overlay` shell | **Backfill**: "You've already earned 21 achievements and reached level 1, Solo." The track fills from 0, then a breakdown: "4 first-time, 3 discovery, 12 ladder tiers and 2 craft", plus a note on achievements that count only from today ("Three at once counts from today"). Foot: Later, **See your track**. **Back on**: "3 earned while they were off", listing them. | backfill · turned back on · held |
| 12 | Away digest lines | Existing `AwayDigestCard` | Achievement lines in the list. A level reached is the lead line ("Level 3 reached: Fleet."), highlighted. The rollup gains "2 achievements · 1 level", and the foot gains **Open achievements**. | one or more achievements · with a level · none (card unchanged) |
| 13 | Celebration queue (no UI of its own) | Web client | Holds while `voice.speech.job?.state === "speaking"` or push-to-talk is held (`pushToTalkSession` / mode `push-to-talk`). Sends everything to the Away digest while away. Merges what is pending into one celebration, led by the biggest. Plays one chime per celebration. | idle · holding · playing · routed to digest |
| 14 | Unlock chime | `src/web/lib/chime.ts` | A new chime kind, distinct from the voice routing chime (`playChime("info")`, one 660 Hz note). Suggested: a short rising two-note figure; the level-up version is a little longer. It follows the existing rate limit and `unlockAudio()` gesture rule. | ordinary · level-up · off (setting) |
| 15 | Settings › Achievements | New `SETTINGS_CATEGORIES` entry (icon ✦, group *Sessions*, scope machine) | Blurb: "Goals to reach by using Mission Control, and your level from 0 to 4. Achievement data stays on this machine and is never sent through telemetry. Agents are never told about achievements." Rows: **Show achievements** switch (after default-on), **Play a chime when you unlock something** (this screen) with ♪ **Hear it**, and a "Where to find them" note naming the ✦ glyph and the palette. | preview stage (a note pointing to the Feature flags row instead of the switch) · default-on (switch shown) · off |
| 15b | Display › Title bar row | Existing title-bar checklist (`TopbarPanel`, anchor `display/topbar`), fed by `OPTIONAL_ITEMS` | Checkbox **Achievements**: "The ✦ glyph that opens your achievements. Hiding it keeps achievements on; reach the page from the palette or a celebration." Listed only while achievements are on. | checked (default) · unchecked (glyph hidden) · absent (flag off or achievements off) |
| 16 | Feature flag row | `FEATURE_FLAGS` entry, shown automatically in Settings › Feature flags | "Achievements" · preview · "Goals to reach by using Mission Control, with a level from 0 to 4. Data stays on this machine." | on · off |
| 17 | Palette entry | `palette-index.ts` page provider | "Achievements" (kind page, glyph ✦) → `#/achievements`. | present only while the flag is on and achievements are on |
| 18 | Off empty state | The route, when opened while off | A `.workflow-empty` panel: "Achievements are off. Progress is still tracked on this machine." with a link to Settings › Achievements | off |

## State matrix

| State | Glyph | Page | Ribbon / dialogs | Away digest | Settings category | Palette |
| --- | --- | --- | --- | --- | --- | --- |
| Locked achievement | n/a | Dashed item with exact how-to text | n/a | n/a | n/a | n/a |
| Unlocked achievement | n/a | Item with what you did and the date; backfilled ones say "Before <enable date>" | Ribbon (one-off) | A line | n/a | n/a |
| Ladder in progress | n/a | Tick rail with partial fill and `value / next` | Ribbon (tier or gating tier) | A line | n/a | n/a |
| Level reached | n/a | Track station filled; next stop updates | Level-up dialog (merged with any tiers) | Lead line, highlighted | n/a | n/a |
| Glyph hidden in Display | Hidden | Unchanged, reached by palette, celebrations and Settings | Unchanged | Unchanged | Unchanged | Shown |
| Achievements off | Hidden | Off empty state | None; tracking continues; "back on" summary later | None | Switch off, still shown | Hidden |
| Preview flag off | Hidden | No route | None | None | Category hidden; only the Feature flags row | Hidden |

## Copy deck (draft)

Plain and warm: one short line of congratulations, no exclamation marks. Achievement names, how-to text and what-you-did text are the draft catalogue's, held verbatim in `_gen/data.mjs` and shown in the mockup.

| Where | Copy |
| --- | --- |
| Glyph tooltip | Achievements |
| Page heading / blurb | Your track · "Level 2 of 4 · 29 of 64 earned. Kept on this machine only." |
| Track caption | "Levels 1 to 4 follow Steve Yegge's levels 5 to 8, the levels about coding agents. A level needs every achievement listed under it." |
| Level 0 station | Newcomer · Below Yegge 5 · "Where everyone starts" |
| Ribbon, one-off | Achievement unlocked · Discovery / **Line by line** · You sent a line comment from the files viewer. Nicely done. / View on your track |
| Ribbon, gating tier | Ladder tier · gates level 3 / **PRs shipped · 50** · Your 50th pull request merged. That's 1 of 2 for Fleet; Ten at once is still needed. |
| Level-up | Level up / Level 3 · Yegge level 7 / **Fleet** / "You ran ten sessions at once and shipped 50 pull requests: ten or more agents, managed by hand." / Next stop · 4 Orchestrator · Yegge 8: building your own orchestrator / Also unlocked: PRs shipped · 50 |
| Backfill | Achievements are on / "You've already earned 21 achievements and reached level 1, Solo." / "From your history: 4 first-time, 3 discovery, 12 ladder tiers and 2 craft." |
| Back on | Achievements are back on / "3 earned while they were off" |
| Away digest | "Level 3 reached: Fleet." · "Ten at once. Ten of your sessions were working at the same moment." · rollup "2 achievements · 1 level" |
| Off empty state | "Achievements are off. Progress is still tracked on this machine." |

The page's group blurbs:
- **First time:** "One for each task kind. Outcomes count, however the task was dispatched."
- **Discovery:** "Each one teaches a feature. Only your own hands-on action counts, never Foreman or autopilot acting for you."
- **Ladders:** "Counts of real outcomes. Automation counts here. Every tier is its own unlock."
- **Craft:** "Good practice. None of these penalise an agent for asking a question."

## Reuse list

| Need | Reuse | Where |
| --- | --- | --- |
| Glyph button + tooltip | `.ghost-btn.glyph-btn`, `Tooltip` | `src/web/components/Topbar.tsx`, `src/web/components/Tooltip.tsx` |
| Optional title-bar item and its Display toggle | `OPTIONAL_ITEMS` + `isTopbarItemShown`; the Display › Title bar checklist renders every optional item | `src/shared/topbar-items-settings.ts`, `src/web/components/TopbarPanel.tsx` |
| Route, page slot, palette | `MissionRoute`, hash parse and serialise, `AppPageShell` slot, palette page row + `routeDestination` | `src/web/workflows/useWorkflowRoute.ts`, `src/web/components/AppPageShell.tsx`, `src/web/lib/palette-index.ts` |
| Page header and empty state | `ExecutionPage` frame classes (`.workflow-page-head`, `.workflow-eyebrow`), `.workflow-empty` | `src/web/workflows/ExecutionPage.tsx`, `src/web/styles.css` |
| Dialogs | `Overlay` with a new `OVERLAY_IDS` entry, `.modal` / `.modal-head` / `.modal-foot` / `.modal-bleed` | `src/web/components/Overlay.tsx` |
| Task-kind emblems | `TASK_KIND_INFO` icon shapes, `TaskKindIcon` | `src/shared/task.ts`, `src/web/components/TaskKindMark.tsx` |
| Away digest | `AwayDigestCard`, `AwayDigest` lines, a new `AlertKind` | `src/web/components/AwayDigestCard.tsx`, `src/shared/away-buffer.ts`, `src/shared/alerts.ts`, `src/web/lib/awayMode.ts` |
| Voice hold signals | `VoiceWindow` context: `voice.speech.job.state`, `pushToTalkSession`, `mode` | `src/web/components/VoiceIndicators.tsx`, `src/shared/voice-speech.ts` |
| Chime | `playChime`, `unlockAudio`, the rate limit | `src/web/lib/chime.ts` |
| Settings | `SETTINGS_CATEGORIES`, `.settings-toggle`, `ConsoleSwitch` (`.sc-switch`), scope badges, `data-anchor="achievements/<slug>"` | `src/shared/settings-registry.ts`, `src/web/components/settings-console.tsx`, `src/web/components/InboxSettingsPanel.tsx` |
| Preview flag | `FEATURE_FLAGS` entry, `useFeatureFlag` | `src/shared/feature-flag-registry.ts`, `src/web/useFeatureFlag.ts`, `docs/feature-flags.md` |
| Placement clear of voice | Voice card stack (bottom right), voice button and transcript (bottom left), toasts at z 45, modals at z 50 | `src/web/voice-cards.css`, `src/web/components/LaunchFailures.tsx` |
| Tokens | `--find` (achievement tone), `--panel*`, `--border*`, `--fg`, `--muted`, `--dim`, `--idle`, `--exited`, `--working`, `--radius`, `--shadow`, `--sans`, `--mono` | `src/web/styles.css`, `src/web/skins/*.css` |

## Skins

The mockups show the Default skin only (decision 8). All five skins define `--find`:

| Skin | `--find` |
| --- | --- |
| Default | `#e3b341` |
| Daylight | `#d4a72c` |
| Paper | `#c9971f` |
| Blueprint | `#ffd866` |
| Neon Dusk | `#ffd34d` |

Alias it once as an `--achievement` token in `:root` so every skin inherits it. On the light skins (Daylight and Paper), gold text needs a darker mix to meet contrast. Use the gold for fills, borders and emblems, and keep body text in `--fg` and `--muted`. Paper's serif display font and Blueprint's uppercase mono headings apply to the page heading automatically. The UI phases must check every surface in all five skins.

## Accessibility and motion

- The ribbon uses `role="status"`, never steals focus, and its ✕ and View buttons are reachable by keyboard.
- The dialogs trap focus through `Overlay`. Escape closes them.
- Every animation has a `prefers-reduced-motion` fallback: track fill, marker slide, glow and ribbon rise.
- Every interactive element is wrapped in `Tooltip` (`test/tooltip-coverage.test.ts`).

## Implementation notes for the phased plan

- Adding the glyph as an **`OPTIONAL_ITEMS` entry** gives it the Display › Title bar checkbox (decision 13) with no new settings plumbing. The checklist must list it only while achievements are available. It is not a page segment, so the four page-segment guards are not tripped. `e2e/specs/topbar-one-row.spec.ts` should still be re-run, because the glyph adds about 38px.
- Each new dialog's spec calls `expectContentClearsBorder` from `e2e/fixtures/modal-inset.ts`.
- Every UI surface above needs a Playwright spec. Use the fake agent fixtures, select by role and label, and add no test ids.
- The settings onboarding contract applies to the off switch and the chime: a stable key, access policy and searchable anchors.
- `src/web/useEventStream.ts` must handle any new `ServerEvent` exhaustively.
- The page's "just unlocked" glow needs the View link to carry the item id: `#/achievements?item=line-by-line`, or an equivalent route field.

## Out of scope

The data model, unlock evaluation, backfill sources, hands-on attribution, preview-flag wiring on the server, and telemetry exclusion belong to the Achievements phased plan. So do the open catalogue items: level names and gates, thresholds, tier-1 overlaps, and craft as ladders. This plan uses the draft names and does not settle them.
