# Phase 3: Triage & Interactive Overlays (Inbox, Dispatch, Palette, Missions, Roundup & Voice)

## 1. Outcome & Value

Brings every modal, slide-over, command palette, and floating voice surface into Orca's unified dialog and overlay language: translucent frosted dialog surfaces, `10px` corners, `--dialog-border` hairlines with subtle top rim, inverted monochrome primary Submit buttons, quiet ghost Cancel/Remind back-out controls, and Lucide icons.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 4 and 5; touches disjoint TSX files and CSS sections).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Attention Inbox & Reviews (`AttentionInbox.tsx`, `InboxSplitView.tsx`, `InboxHead.tsx`, `InboxAnswer.tsx`, `ReviewModal.tsx`, `PlanDecisions`, `AskedQuestion.tsx`, `HeldReplies.tsx`):**
   - Match the approved Orca Inbox dialog mockup: clean header + pill filter tabs, hairline split list/detail pane, flat selectable option cards (`--border-strong`, crisp radio indicator, subtle Recommended badge), quiet ghost Remind/Cancel, inverted primary Submit.
2. **Dispatch & Task Authoring (`DispatchModal.tsx`, `GuidedDispatch.tsx`, `DispatchModeToggle.tsx`, `DispatchPersonaField.tsx`, `DispatchTrustCard.tsx`, `RepoCombobox`):**
   - Restyle Dispatch modal into Orca's clean `Create worktree` dialog feel: crisp field labels, compact `28-32px` controls, clear segmented mode switchers, Lucide icons, monochrome `Dispatch now` primary button, quiet ghost `Cancel`.
3. **Command Palette (`Palette.tsx`):**
   - Restyle `⌘K` palette with Orca's jump-palette highlight (soft foreground-mixed selection + subtle inset ring so selection stays unmistakable in both dark and light skins), `14px` Lucide category icons, and crisp `ShortcutKeyCombo`-style keycaps.
4. **Recurring Missions & Roundup (`RecurringMissionsPanel.tsx`, `src/web/components/schedules/*`, `ReportPanel.tsx`, `AwayDigestCard.tsx`):**
   - Restyle slide-over/modal chrome, schedule rows, cadence chips, and health badges with hairline dividers and quiet semantic dots.
5. **Confirmation & Lifecycle Modals (`CompleteModal.tsx`, `KillModal.tsx`, `ResetModal.tsx`, `RequeueModal.tsx`, `AssignResetModal.tsx`, `BacklogBulkEditModal.tsx`, `BacklogDeleteModal.tsx`, `WhatsNew.tsx`, `UpdateDialog.tsx`, `ProductIssueModal.tsx`):**
   - Standardize dialog headers, descriptions, and unified footer alignment (destructive solid red strictly for irreversible actions like Kill/Delete; ghost for Cancel/Close/Dismiss).
6. **Voice Surfaces (`VoiceFloatingSurface.tsx`, `VoiceCardView.tsx`, `VoiceCardHost.tsx`, `SpeakerOverlay.tsx`, `src/web/voice-cards.css`):**
   - Align floating voice cards and speaker overlay with Orca's elevated notice card styling (`--dialog-surface`, `--dialog-border`, `--elevation-floating`, Lucide mic/speaker icons) while strictly preserving the shared click-to-dismiss status notice contract from `AGENTS.md`.

### Explicit Non-Goals
- Do **not** alter Topbar, Console, Board, or Line Strip (Phase 2).
- Do **not** alter `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts` (Phase 4) or `#/settings`, `#/residents`, Copilot, Achievements (Phase 5).
- Do **not** break `--modal-inset` / `.modal-bleed`, `data-dialog-default` Cmd+Enter semantics, or voice transcript clearance inside dialogs.

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 shared role tokens, `.btn-primary`, `.modal` base shell, and `Icon.tsx`, plus Phase 2's `--topbar-h` geometry.
- `src/web/styles.css` sections owned by Phase 3: Review Modal & Attention Inbox (~lines 7935-9537), Dispatch Modal & Guided Dispatch (~lines 13087-14544), What's New / Update / Complete / Kill / Reset / Roundup (~lines 14633-15199), Recurring Missions (~lines 41772-42427), plus `src/web/voice-cards.css`.
- `e2e/fixtures/modal-inset.ts` (`expectContentClearsBorder`) gates modal horizontal inset; `test/review-modal-scroll.test.ts` and `test/voice-shell-electron.test.ts` / `test/voice-status-line-electron.test.ts` guard overflow and voice window geometry.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Attention Inbox is already approved (`docs/mockups/orca-theme/console-dark.html`, `console-light.html`).
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-3/` for:
     - `dispatch-and-palette.html` (Dispatch Modal + Guided Dispatch + `⌘K` Command Palette)
     - `missions-roundup-voice.html` (Recurring Missions + Roundup slide-over + Voice confirmation/status cards + Kill/Complete confirm modal)
   - Present paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Attention Inbox, Split Inbox, Review Modal & Plan Decisions:**
   - Update `AttentionInbox.tsx`, `InboxSplitView.tsx`, `ReviewModal.tsx`, and `styles.css` (~lines 7935-9537).
3. **Restyle Dispatch Modal & Guided Dispatch:**
   - Update `DispatchModal.tsx`, `GuidedDispatch.tsx`, `DispatchModeToggle.tsx`, and `styles.css` (~lines 13087-14544).
4. **Restyle Command Palette, Recurring Missions, Roundup & Confirm Modals:**
   - Update `Palette.tsx`, `RecurringMissionsPanel.tsx`, `ReportPanel.tsx`, `CompleteModal.tsx`, `KillModal.tsx`, `ResetModal.tsx`, `RequeueModal.tsx`, `WhatsNew.tsx`, and their `styles.css` blocks.
5. **Restyle Voice Cards & Speaker Overlay:**
   - Update `VoiceCardView.tsx`, `SpeakerOverlay.tsx`, and `src/web/voice-cards.css` (preserving all click-to-dismiss status-notice rules and keyboard Dismiss button).
6. **Verify contrast, modal inset, Electron voice tests, and targeted E2E specs.**

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. Preserves `Cmd+Enter` default action binding, voice form-fill controls, and `.is-desktop ... -webkit-app-region: no-drag` rules for every modal/popover.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/review-modal-scroll.test.ts test/complete-kill-modal-render.test.ts test/update-dialog-modal.test.ts test/style-literals.test.ts test/styles-tokens.test.ts test/styles-contrast.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/voice-shell-electron.test.ts test/voice-status-line-electron.test.ts test/voice-surface-placement-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/attention-inbox-dismiss.spec.ts e2e/specs/async-input-dashboard.spec.ts
```

## 8. Merge & Exit Criteria

- Operator approved Phase 3 mockups prior to code changes; no mockups committed.
- All modal inset checks, voice Electron tests, and targeted overlay E2E specs pass.
- Redacted Dark & Light screenshots of Attention Inbox, Dispatch Modal, Command Palette, and Voice Cards attached to the PR.

## 9. Downstream Handoff

- Disjoint from Phases 4 and 5; no downstream phase depends on Phase 3. Preserves all Phase 1 and Phase 2 shared contracts.

## 10. Cross-Phase Audit Record

- Audited against Phases 1-2 contracts and Phases 4-5 file lists: zero TSX file collisions and disjoint `styles.css` line ranges confirm safe concurrent execution in Group C.
