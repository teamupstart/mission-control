# Phase 3: Triage & Interactive Overlays (Inbox, Dispatch, Palette, Missions, Roundup & Voice)

## 1. Outcome & Value

Brings every modal, slide-over, command palette, and floating voice surface into Orca's unified dialog and overlay language: translucent frosted dialog surfaces, `10px` corners, `--dialog-border` hairlines with subtle top rim, inverted monochrome primary Submit buttons, quiet ghost Cancel/Remind back-out controls, and `<Icon />` vector glyphs.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 4 and 5; touches disjoint TSX files and `styles.css` section banners).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Attention Inbox & Reviews (`AttentionInbox.tsx`, `InboxSplitView.tsx`, `InboxHead.tsx`, `InboxAnswer.tsx`, `ReviewModal.tsx`, `PlanDecisions`, `AskedQuestion.tsx`, `HeldReplies.tsx`):**
   - Implement the committed Attention Inbox baseline specification in [plan.md](plan.md): clean header + pill filter tabs, `1px` vertical split between queue list and detail pane, flat selectable option cards (`--border-strong` selected state, crisp radio indicator, subtle Recommended badge), quiet ghost Remind/Cancel, inverted primary Submit.
2. **Dispatch & Task Authoring (`DispatchModal.tsx`, `GuidedDispatch.tsx`, `DispatchModeToggle.tsx`, `DispatchPersonaField.tsx`, `DispatchTrustCard.tsx`, `RepoCombobox`):**
   - Restyle Dispatch modal into Orca's clean dialog grammar: crisp field labels, compact `28-32px` controls, segmented mode switchers (`.dispatch-mode-toggle`, `.ensemble-dispatch`), `<Icon />` glyphs, monochrome `Dispatch now` primary CTA, quiet ghost `Cancel`.
3. **Command Palette (`Palette.tsx`):**
   - Restyle `⌘K` palette (`.pal*`) with soft foreground-mixed active selection + subtle inset ring so selection stays unmistakable in both dark and light skins, `<Icon size="md" />` category icons, and crisp keycaps.
4. **Recurring Missions & Roundup (`RecurringMissionsPanel.tsx`, `src/web/components/schedules/*`, `ReportPanel.tsx`, `AwayDigestCard.tsx`):**
   - Restyle slide-over/modal chrome, schedule rows, cadence chips, and health badges with hairline dividers and quiet semantic dots.
5. **Confirmation & Lifecycle Modals (`CompleteModal.tsx`, `KillModal.tsx`, `ResetModal.tsx`, `RequeueModal.tsx`, `AssignResetModal.tsx`, `BacklogBulkEditModal.tsx`, `BacklogDeleteModal.tsx`, `WhatsNew.tsx`, `UpdateDialog.tsx`, `ProductIssueModal.tsx`):**
   - Standardize dialog headers, descriptions, and unified footer alignment (destructive solid red strictly for irreversible actions like Kill/Delete; ghost for Cancel/Close/Dismiss).
6. **Voice Surfaces (`VoiceFloatingSurface.tsx`, `VoiceCardView.tsx`, `VoiceCardHost.tsx`, `SpeakerOverlay.tsx`, `src/web/voice-cards.css`):**
   - Align floating voice cards and speaker overlay with Orca's elevated notice card styling (`--dialog-surface`, `--dialog-border`, `--elevation-floating`, `<Icon />` mic/speaker icons) while strictly preserving the shared click-to-dismiss status notice contract and keyboard Dismiss button from `AGENTS.md`.
7. **Playwright E2E coverage (required by `AGENTS.md`):**
   - Add or extend Playwright specs covering Phase 3 overlays (e.g., adding `e2e/specs/orca-overlays.spec.ts` or extending `e2e/specs/attention-inbox-dismiss.spec.ts`), calling `expectContentClearsBorder` from `e2e/fixtures/modal-inset.ts` on restyled dialogs, verifying preserved accessible names and active selection in Inbox/Dispatch/Command Palette, and confirming voice status-notice dismiss behavior.

### Explicit Non-Goals
- Do **not** alter Topbar, Console, Board, or Line Strip (Phase 2).
- Do **not** touch `.settings-rail-search*` (owned by Phase 5) or Ensembles non-dispatch pages (owned by Phase 4).
- Do **not** alter `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts` (Phase 4) or `#/settings`, `#/residents`, Copilot, Achievements (Phase 5).
- Do **not** break `--modal-inset` / `.modal-bleed`, `data-dialog-default` Cmd+Enter semantics, or voice transcript clearance inside dialogs.

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 shared role tokens, `.btn-primary`, `.modal` base shell, and `<Icon />` / `ICON_SIZES`, plus Phase 2's `--topbar-h` geometry.
- **Disjoint `styles.css` ownership (by banner & selector prefix):**
  - `/* ---- review modal ---- */`, `/* ---- attention inbox ... ---- */`, `/* ---- unified split inbox ---- */`, `/* ---- plan decisions ---- */`, `/* ---- "Remind me later" ... ---- */` (`.review-*`, `.inbox-*`, `.plan-dec-*`, `.remind-*`)
  - `/* ---- dispatch modal ---- */`, `/* ---- guided dispatch ---- */`, `/* ---- themed repo combobox ... ---- */`, `/* Dispatch: Single/Ensemble toggle + strategy config */` (`.dispatch-*`, `.guided-*`, `.repo-combo*`, `.ensemble-dispatch`)
  - Command Palette `.pal*` rules (`.pal` through `.pal-foot`, stopping before `/* ---- skills ... ---- */` and leaving `.settings-rail-search*` to Phase 5)
  - `/* ---- What's new ... ---- */`, `/* ---- auto-update dialog ---- */`, `/* ---- complete-and-close / kill confirms ---- */`, `/* ---- reset-to-origin confirm ---- */`, `/* ---- roundup report (right slide-over) ---- */`, `/* ---- away mode: the return digest ---- */`, `/* ---- Pane option dialog ... ---- */`, `/* ---- recurring missions ---- */`, `/* ---- public product feedback ---- */`, `/* ---- backlog bulk edit dialog ---- */`
  - `src/web/voice-cards.css`
- `e2e/fixtures/modal-inset.ts` (`expectContentClearsBorder`) gates modal horizontal inset; `test/review-modal-scroll.test.ts` and `test/voice-shell-electron.test.ts` / `test/voice-status-line-electron.test.ts` guard overflow and voice window geometry.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Follow the committed Attention Inbox baseline specification in [plan.md](plan.md) (optionally include an Inbox confirmation frame if any detail needs sign-off).
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-3/` for:
     - `dispatch-and-palette.html` (Dispatch Modal + Guided Dispatch + `⌘K` Command Palette)
     - `missions-roundup-voice.html` (Recurring Missions + Roundup slide-over + Voice confirmation/status cards + Kill/Complete confirm modal)
   - Present paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Attention Inbox, Split Inbox, Review Modal & Plan Decisions:**
   - Update `AttentionInbox.tsx`, `InboxSplitView.tsx`, `ReviewModal.tsx`, and their owned `styles.css` banners.
3. **Restyle Dispatch Modal & Guided Dispatch:**
   - Update `DispatchModal.tsx`, `GuidedDispatch.tsx`, `DispatchModeToggle.tsx`, and their owned `styles.css` banners (including `.dispatch-mode-toggle` and `.ensemble-dispatch`).
4. **Restyle Command Palette, Recurring Missions, Roundup, Product Feedback & Confirm Modals:**
   - Update `Palette.tsx`, `RecurringMissionsPanel.tsx`, `ReportPanel.tsx`, `CompleteModal.tsx`, `KillModal.tsx`, `ResetModal.tsx`, `RequeueModal.tsx`, `BacklogBulkEditModal.tsx`, `WhatsNew.tsx`, `UpdateDialog.tsx`, `ProductIssueModal.tsx`, and their owned `styles.css` blocks.
5. **Restyle Voice Cards & Speaker Overlay:**
   - Update `VoiceCardView.tsx`, `SpeakerOverlay.tsx`, and `src/web/voice-cards.css` (preserving all click-to-dismiss status-notice rules and keyboard Dismiss button).
6. **Add/extend Playwright specs and verify:**
   - Write or extend Playwright E2E coverage verifying `expectContentClearsBorder` on restyled dialogs, accessible controls, palette active states, and voice notice dismissal; run unit, Electron voice, and Playwright verification.
   - **Last Group C phase check:** Before finalizing the PR, check whether Phases 4 and 5 have already merged to `main`. If both have merged (so Phase 3 finishes the full restyle), ask the developer: `"Should this feature get a 'what's new' card?"` and only add an entry to `src/server/whats-new-registry.ts` if they say yes.

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. Preserves `Cmd+Enter` default action binding, voice form-fill controls, and `.is-desktop ... -webkit-app-region: no-drag` rules for every modal/popover.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/review-modal-scroll.test.ts test/complete-kill-modal-render.test.ts test/update-dialog-modal.test.ts test/style-literals.test.ts test/styles-tokens.test.ts test/styles-contrast.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/voice-shell-electron.test.ts test/voice-status-line-electron.test.ts test/voice-surface-placement-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/attention-inbox-dismiss.spec.ts e2e/specs/async-input-dashboard.spec.ts
```
(Also run any newly added Phase 3 Playwright spec file.)

## 8. Merge & Exit Criteria

- Operator approved Phase 3 mockups prior to code changes; no mockups committed.
- New/extended Playwright spec (including `expectContentClearsBorder` modal inset assertions), voice Electron tests, and targeted overlay E2E specs pass.
- Redacted Dark & Light screenshots of Attention Inbox, Dispatch Modal, Command Palette, and Voice Cards attached to the PR.
- If Phases 4 and 5 have already merged to `main`, developer has been asked the What's New card question.

## 9. Downstream Handoff

- Disjoint from Phases 4 and 5; no downstream phase depends on Phase 3. Preserves all Phase 1 and Phase 2 shared contracts.

## 10. Cross-Phase Audit Record

- Revision 2: Verified zero TSX file overlap across Group C.
- Revision 3 (Inspector round 1 reconciliation): Added mandatory Playwright spec step with `expectContentClearsBorder`; replaced stale `styles.css` line numbers with verified banner comments and selector prefixes (explicitly owning `.pal*`, `.dispatch-mode-toggle`, `.ensemble-dispatch`, `public product feedback`, and `backlog bulk edit dialog`); referenced committed Attention Inbox baseline in `plan.md`; pinned `<Icon />` API; added merge-order-safe What's New check for whichever Group C phase lands last.
