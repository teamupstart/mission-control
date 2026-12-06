# Achievements Phase 5: Celebrations

Read first: `docs/plans/achievements/plan.md`, `docs/plans/achievements/phased-plan.md`, `docs/plans/achievements/phase-1-core.md`, `docs/plans/achievements/phase-4-page.md`, and the UI plan `docs/plans/achievements-ui/plan.md` (inventory rows 9 to 14, the rules, the state matrix, the copy deck, and Accessibility and motion).

**Match the chosen mockup:** `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/career-track.html`. Open it and its views Unlock, Gating tier, Level up, Backfill, See your track and Away digest. The renders are `shots/career-track-unlock.png`, `-levelup.png` and `-backfill.png` beside it.

## Outcome

Unlocks are celebrated inside the app and never interrupt work:
- An ordinary unlock is a ribbon under the title bar.
- A level reached is a centred dismissible dialog.
- The first enable and a return from the off switch each show one summary dialog.

Several unlocks arriving together are one celebration led by the biggest: a level, then a tier, then a one-off. Nothing plays while a spoken reply is playing or push-to-talk is held. Nothing celebrates during Away mode; unlocks become lines in the "While you were away" card instead. Each celebration plays one chime unless the chime setting is off.

## Entry criteria

Phases 2, 3 and 4 have merged (Phase 1 is their prerequisite). Phase 4 supplies the route, `?item=`, `LevelTrack` and the chime kinds. Phase 2 supplies On the calendar, which this phase's level-up spec uses. Phase 3 also edits the tracker's unlock path (the tour window), so this phase starts after it to avoid two concurrent edits there.

## Scope

1. **Acknowledgement.** `POST /api/achievements/batches/:id/ack` (registered in `src/server/routes.ts`, flag-gated, in `ACTION_EXCLUSIONS`) sets a `pending` batch's status to `celebrated` and emits the `achievements` event, so a second dashboard window drops the same batch. Acknowledging a batch that is no longer `pending` changes nothing.
2. **Away routing (daemon).**
   - While Away mode is on (`src/server/away/config.ts`) and the off switch is on, every new batch, whatever its kind (`live`, `backfill` or `back-on`), gets status `digest` in place of `pending`. `plan.md` is binding here: unlocks during Away mode appear in the "While you were away" card and no celebration follows, so nothing created while away is ever queued for the browser. The off switch wins: while it is off a batch is `quiet`, whatever Away says. The tour window (Phase 3) runs first, so a dropped key never reaches the digest.
   - It feeds the Away buffer an alert of a new `AlertKind` `achievement` (`src/shared/alerts.ts`), with a `KIND_ORDER` entry in `src/shared/away-buffer.ts` and the same cap exemption reports have.
   - `buildDigest` (`src/server/away/digest.ts`) emits structured achievement lines beside the existing string lines: text, the unlock key (absent on a summary line), and whether the line is a level. The card renders them without parsing strings.
   - A `live` batch gives one line per unlock. A `backfill` or `back-on` batch gives the summary as lines instead of a dialog: for backfill, "You've already earned n achievements and reached level m, Name." and the line naming what counts only from today; for back-on, "n earned while achievements were off". In both cases a level reached is the highlighted lead line, as for live batches.
   - **The achievement lines are durable; the card is built from the store.** The Away watcher keeps its unclaimed digest in memory only (`pending` and `takePending` in `src/server/away/watcher.ts`), so it must not be the only record of an achievement line. A batch stays `digest` until a dashboard has actually been handed a digest containing its lines; only then (inside `GET /api/away/digest`, after `buildDigest` returns a non-empty digest) does it become `digest-claimed`. Nothing else sets `digest-claimed`.
   - **Restart while away:** on startup, while Away is on, the watcher folds `achievement` alerts rebuilt from batches still `digest` into the new window, so the return digest carries them.
   - **Restart after return, before the claim:** on startup, while Away is off and batches are still `digest`, the watcher seeds its `pending` digest with `achievement` alerts rebuilt from those batches. `buildDigest` treats an achievement-only buffer as not empty, so `GET /api/away/digest` returns a card with just those lines. The window's other lines were held in memory and are lost by the restart, as they are today; that existing behaviour is out of scope.
   - **The dashboard claims a waiting digest, not only on a return it saw.** Today `useAwayMode` (`src/web/lib/awayMode.ts`) claims only when it observes Away go from on to off, so a dashboard opened after the return (or after a restart) never asks. The achievements view gains `awayDigestWaiting`: true while Away is off and any batch is still `digest`. When it is true, `useAwayMode` claims the digest once, as on a return, and shows the card. Two windows race safely, because the claim is read-once: the second gets 204. This also covers a return that happened while no dashboard was open, restart or not.
   - No path turns a `digest` or `digest-claimed` batch back into `pending`, and the acknowledgement route never sees one. A batch created while away is never celebrated; its lines reach the "While you were away" card, at the latest when a dashboard next loads.
3. **Celebration queue (web).** `src/web/achievements/celebrations.ts`:
   - It reads the store's undelivered batches.
   - It holds while `voice_state` reports the speech job `speaking` or `mode === "push-to-talk"`, while Away mode is on, while a guided tour is active (`tourActive` in the view, from Phase 3's daemon-wide window, so every dashboard window holds), and while `achievementsEnabled` is false. The UI plan's `pushToTalkSession` note is superseded: that field means push-to-talk is configured, not held. The voice hold has no time limit; it ends when the daemon clears `voice_state`, which it owns.
   - When clear, it merges everything pending into one celebration led by the biggest. If a `backfill` or `back-on` batch is among them, the celebration is that summary dialog, and it lists the live unlocks alongside; otherwise a level reached leads (dialog), then a tier, then a one-off (ribbon). It plays one chime (`achievement-level` when the lead is a level, else `achievement`), only if `achievementsChime` is on, keeping the `unlockAudio()` gesture rule.
   - It shows the celebration, and acknowledges every merged batch when it is shown.
4. **`UnlockRibbon`.**
   - Full width under the title bar (`top: var(--topbar-h)`), above content and below modals.
   - `role="status"`; never takes focus.
   - Shows the emblem, the eyebrow (group, or "Ladder tier · gates level n"), the name, the did text, "Nicely done.", a mini 0 to 4 track and "+n more".
   - Gating-tier copy is a template over `LEVELS`: "That's n of m for <Level>; <remaining gates> still needed." (for example "That's 1 of 3 for Fleet; Ten at once and Standing orders are still needed."). It supersedes the UI plan's two-gate example.
   - **View on your track** opens `#/achievements?item=<lead key>`; ✕ closes it.
   - Dismisses itself after 7 seconds with a draining bar; reduced motion drops the animation.
5. **`LevelUpDialog`.**
   - `Overlay` with a new `OVERLAY_IDS` entry, `.modal`, `.modal-head`, `.modal-bleed` body and `.modal-foot`, about 860px wide.
   - Shows the eyebrow "Level n · Yegge level m", the name, the sentence, and the compact `LevelTrack` with the marker sliding to the new station.
   - Then "Next stop" with its gates, "Also unlocked", and the level 4 copy.
   - Foot: **View your track** and **Close**. Escape closes it.
6. **`AchievementsSummaryDialog`**, in the same shell, with Later and **See your track**:
   - **Backfill:** "You've already earned n achievements and reached level m, Name.", the track filling from 0, the breakdown by group, and the line naming what counts only from today. It does not explain the level cap.
   - **Back on:** "n earned while they were off" and the list, plus the level reached when any absorbed batch rose a level.
7. **Away digest card.** `src/web/components/AwayDigestCard.tsx` renders the achievement lines:
   - A level line leads and is highlighted.
   - The rollup gains "n achievements · n level".
   - The foot gains **Open achievements**.
   - With no achievement lines the card is unchanged.
8. **Docs.** A "Celebrations" section in `docs/achievements.md`, and a line in the Away mode docs about achievement lines.

**Non-goals:** new unlock sources, page changes beyond reading `?item=`, macOS notifications (never), and flag promotion.

## Repository findings

- `voice_state` is daemon state (`src/server/voice/state.ts`, `src/shared/voice-speech.ts`, `src/shared/voice.ts`) that the web reads through `VoiceWindow` (`src/web/components/VoiceIndicators.tsx`).
- The Away watcher folds alerts through `foldAlerts` (`src/server/away/watcher.ts`), and `AwayDigest.lines` are strings today.
- The watcher's unclaimed digest (`pending`) is memory only and read once by `GET /api/away/digest` (`src/server/routes.ts`). The dashboard claims it only when `useAwayMode` (`src/web/lib/awayMode.ts`) observes Away go from on to off, so a restart, or a dashboard opened after the return, loses it today.
- Toasts sit at z 45 and modals at z 50; the voice card stack is bottom right and the voice controls bottom left (`src/web/voice-cards.css`).
- Spec patterns: `expectContentClearsBorder` (`e2e/fixtures/modal-inset.ts`), and scripting SSE frames in the browser as the session-handoff specs do.

## Tests and verification

**Unit:**
- Queue merge order (level over tier over one-off).
- Hold on speaking, on push-to-talk held, while away, during a tour, and while the off switch is off.
- A summary batch absorbs live batches pending with it.
- Chime kind choice, and silence with the setting off.
- One acknowledgement per merged batch.
- Tracker `digest` status while away for `live`, `backfill` and `back-on` batches alike, and `quiet` winning while off.
- `digest` lines rebuilt into the open window after a restart while away.
- After a restart once back, batches still `digest` seed the watcher's pending digest; `GET /api/away/digest` returns their lines in a non-empty digest, and only then are they `digest-claimed`. They are never `pending`, and never `digest-claimed` before a digest carrying them is handed over.
- `awayDigestWaiting` is true while Away is off with a `digest` batch, and false once the digest is claimed.
- `useAwayMode` claims once when `awayDigestWaiting` is true without having seen the return (extending the Away mode tests).
- No `digest` or `digest-claimed` batch is ever returned by `undeliveredBatches()`.
- `buildDigest` structured lines and rollup, extending `test/away-digest.test.ts`.

**`e2e/specs/achievements-celebrations.spec.ts`,** with fake agents and the flag on:
- Completing a chat task shows one ribbon led by Tasks completed · 1 (a tier beats a one-off) with "+1 more" for First chat. View opens the page and the item is highlighted; ✕ and the timeout dismiss it. The flag is on from the start with an empty history, so no summary dialog appears first.
- Level-up:
  1. Seed unlocks for First ship, PRs shipped up to 50, and Three at once, in a `celebrated` batch row (contract 6).
  2. Create a recurring mission through the schedules route.
  3. The Level up dialog shows Squad.
  4. `expectContentClearsBorder` passes on it.
- Backfill: seed merged-PR records, then turn the flag on. One summary dialog appears with its counts and the line about what counts from today, and `expectContentClearsBorder` passes.
- Back on: turn `achievementsEnabled` off, unlock something, and turn it on again. One back-on dialog appears.
- Voice hold: a scripted `voice_state` frame with the speech job `speaking` delays the ribbon until a clear frame arrives; the same for `mode: "push-to-talk"`.
- Away: Away on, then an unlock gives no ribbon. On return, the digest card shows the achievement line, Open achievements opens the page, and no ribbon or dialog follows after the card is claimed.
- Away, restart before the claim: Away on, unlock something, turn Away off with no dashboard open, restart the daemon, then load the dashboard. The digest card shows the achievement line, no ribbon or dialog appears, and `GET /api/achievements` then reports the batch claimed.
- Away summary: Away on, seed merged-PR records and turn the flag on. No summary dialog appears, then or after return. The digest card leads with the backfill summary line and the line about what counts from today.
- Each surface renders in the five skins.

**Commands:** re-run the Phase 4 page spec and `e2e/specs/topbar-one-row.spec.ts`. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and `npm run test:e2e` for these specs. Attach screenshots to the pull request; do not commit them.

## Merge and exit criteria

All of the above pass. The ribbon, dialogs and digest lines match the mockup's views in the Default skin and read correctly in the other four. With the flag off nothing celebrates.

## Downstream handoff

This is the last phase. After it merges the feature is complete behind the `achievements` preview flag. Promotion to default-on, where the Show achievements switch appears, is a separate flag lifecycle change.

## Cross-phase audit

- Consumes Phase 1's batches and status vocabulary. It adds the `celebrated`, `digest` and `digest-claimed` statuses, which contract 3 reserves for this phase.
- Consumes Phase 4's route, `LevelTrack` and chime kinds unchanged, and Phase 2's On the calendar for the level-up spec.
- Away routing edits the Phase 1 tracker after Phases 1 to 4 have merged, so no concurrent phase touches it. The tour window that Phase 3 added stays in front: an unlock it drops is never routed to the digest.
