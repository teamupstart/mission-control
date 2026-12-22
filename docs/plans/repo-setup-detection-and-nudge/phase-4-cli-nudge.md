# Phase 4: CLI nudge (FR-03 phase 4)

Source: [plan.md](plan.md) sections 4.5 and 5; index: [phased-plan.md](phased-plan.md). Builder: Ife (D3). Target merge: 2026-12-23 if ready, otherwise Q1 (D17).

## 1. Outcome

A Claude Code session started in a repository that has not run setup shows one row above the prompt: the repository's name and what is missing, with **s Start agent setup**, **l Not now** and **n Never for this repository**. Start files the same separate setup task the dashboard files. Every choice answers with a short toast. The daemon decides whether the row appears; the mod only draws it.

## 2. Entry criteria and dependencies

- Starts when phase 1 and its pending-view follow-up have merged. A registration whose setup view was still running at the daemon's 500 ms deadline answers `repoSetupPending: true` instead of the block; the mod makes one `POST /dispatch/repo-setup/pending { sessionId }` read and draws the row from its `{ repoSetup? }` answer (`docs/repo-setup.md`). The read's wait and cleanup are the route's contract in `docs/repo-setup.md`; the mod needs no retry. The registration answer's `repoSetup` block, `POST /dispatch/repo-setup`, the copy, the receipts and the test fakes are phase 1's.
- **Merges only after phase 2 has merged.** Rebase onto `main` first, so Start files a real task when this lands. Until then the route answers 503 with the "unavailable" receipt, which the mod toasts like any refusal.

## 3. Scope and non-goals

In scope: a pure row model and its drawing in `src/modv2/hooks/`, its place in the `AbovePrompt` render, the three buttons and their posts, the toasts, the per-process row state, engine and unit tests, and the docs paragraph in `docs/headless-mode.md`.

Not here: any daemon, route or shared contract change (phases 1 and 2), the banner card's three rows, the start menu's rows, `mctl`, and `src/mod/` (the retired v1 mod).

## 4. Repository findings and inherited contracts

- `src/modv2/hooks/register.ts` handles `ui.render` for `AbovePrompt` by composing the banner tree and the launcher band into one `Box`. The row is a third child there, under the band.
- `src/modv2/hooks/trust-notice.ts` is the pattern: a pure mapping from a registration block to what is shown, with `register.ts` remembering per session what was already shown (`liveOffShown`). A `/clear` re-registers with a new session id, so the per-process row state lives in the mod, not in the session.
- Buttons with hotkeys exist (the band's `1 Open`, the menu's digits). The start menu holds `1` to `6` and the banner holds `i`, so the row uses `s`, `l` and `n`. Toasts (`$.ui.toast`) have no actions.
- The launcher's start dialog opens for about 1.5 s on a fresh start (`launcher.ts`, `launcher-model.ts`). The row must not draw while it is open. It disappears at the first prompt, using the same signal the launcher and banner use for "before the first prompt".
- Daemon calls go through the v2 daemon helper (`src/modv2/hooks/daemon.ts`), which sends `x-harness-token` and `x-harness-surface: mod`. `/dispatch/` is already in `src/mod/allowed-calls.json`. So the allowed-call scan (`scripts/build-modv2.ts`, `scripts/mod-calls.mjs`) needs no list change.
- Pinned tests that must stay unchanged: the banner's three rows (`test/modv2-banner.test.ts`, `src/modv2/engine-tests/banner.test.ts`), the launcher menu (`test/launcher-menu.test.ts`, `src/modv2/engine-tests/launcher.test.ts`) and the trust toasts (`test/modv2-trust-notice.test.ts`).
- Inherited from phase 1:
  - the `repoSetup` block `{ repoName, reasons, line }`, present only under plan 4.5's conditions;
  - `HomeRepoSetupRequestSchema` and `HomeRepoSetupAnswerSchema`;
  - `repoSetupCopy` (button labels) and `repoSetupReceipt` (the toast text, also returned as `receipt`);
  - the fakes in `test/helpers/home-dispatch-fakes.ts`.

## 5. Implementation steps

1. **Model.** `src/modv2/hooks/repo-setup-row.ts` holds pure functions.
   - `repoSetupRowModel(answer, state)` returns the row or null.
   - One per-process row state: `waiting` (a block arrived), `shown`, then `gone` (the first prompt, or a choice the daemon answered), never left in the process. The row is returned on every render while `shown`, so a render after a dashboard Start still draws it; it is null with no block, while the start dialog is open, and once `gone`, so a `/clear` never redraws it.
   - Labels are `repoSetupCopy`'s `start`, `later` and `never` for the block's `repoName` and `reasons`, unchanged after the hotkey letter; the line is the block's `line`, fitted to `bodyColumns`.
2. **Draw.** A `Box` with the line and three `Button`s with hotkeys `s`, `l` and `n`, in theme roles only (warning for the line, plain for buttons), readable with `NO_COLOR`.
3. **Compose.** In the `AbovePrompt` handler in `register.ts`, append the row under the banner and launcher. When only the row exists, return it alone. When none exists, call `next(e)`.
4. **Choices.**
   - Each button posts `{ sessionId, choice }` to `/dispatch/repo-setup` through the daemon helper.
   - An answer (200, or a 409 or 503 refusal, each with its `receipt`) toasts the receipt and sets `gone`, so the row leaves at once.
   - A transport failure (no answer, a timeout, or a body without a receipt) toasts one line naming it and leaves the row `shown`, so the person can press again.
5. **Memory.** Keep the row state in the mod's process state, alongside `liveOffShown`. A resume, fork or compact start never draws the row, because the daemon omits the block for those.
6. **Docs.** Add the row to `docs/headless-mode.md`, in the start-up section (phase 1 adds only the link to `docs/repo-setup.md` there): what it says, its keys, and that Not now quiets the repository for 7 days across the dashboard and the CLI.

## 6. Data, API and compatibility

Mod only. An older daemon never sends `repoSetup`, so the row never draws. Nothing else in the registration answer changes. No new allowed call, flag or setting.

## 7. Tests and verification

- `test/modv2-repo-setup-row.test.ts`, pure:
  - no block gives no row;
  - a block gives the row, each label equal to `repoSetupCopy`'s after its hotkey letter;
  - the row is null while the start dialog is open, then returned on every render while `shown`, and null once `gone` (after the first prompt or a choice), with no way back in the process;
  - a narrow `bodyColumns` fits the line.
- `src/modv2/engine-tests/repo-setup.test.ts`, with the phase 1 fakes:
  - the row draws from a registration answer;
  - each key posts its choice and toasts the receipt;
  - a transport failure leaves the row `shown` with its toast, and pressing the key again with the daemon answering posts once more, toasts the receipt and sets `gone`;
  - a 409 `open-pr` toasts its receipt;
  - a 503 toasts the unavailable receipt;
  - `/clear` does not redraw;
  - dashboard first: with the row shown, a Start filed through `POST /api/repos/setup` between renders leaves the row on the next render, and `s` then toasts the `existing` receipt naming that task;
  - a row drawn before a dashboard choice is not withdrawn and still leaves at the first prompt; a key pressed on it posts its choice (a Start gets plan 4.3's answer then, refusal included), the daemon records it under plan 4.2's rule (a Not now after a dashboard Never keeps `never_at`; a stale Not now after a dashboard Not now keeps the first `quiet_until`, and with a faked clock past it a new session draws the row again), and the toast shows the receipt;
  - the banner and launcher trees are unchanged with and without the row.
- Commands: `npm run test:modv2` and `node --test --import ./test/setup-state.mjs --import tsx test/modv2-repo-setup-row.test.ts`, then `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and `npm run smoke`. The mod has no Playwright harness (`docs/plans/modv2-launcher/plan.md`); the engine tests stand in. CI runs the full suites.
- By hand once phase 2 is on `main`: `mctl setup` and the `repo-setup` flag on, with two scratch repositories that have no `AGENTS.md`. In the first, which has a GitHub `origin`, check that the row shows and Start files the task. In the second, choose Not now and check that a new session draws no row; if phase 3 is already on `main`, also check that the note leaves an open dashboard form at once (plan 4.5). Record the result in the pull request. The full cross-surface pass is `phased-plan.md` section 6.

## 8. Merge and exit criteria

The engine and unit tests above pass. The allowed-call scan, the smoke check and `mctl doctor`'s `mod-calls` check stay green. The pinned banner, launcher and trust tests are unchanged. The branch is rebased onto phase 2. If this phase merges after phase 3, the cross-surface pass in `phased-plan.md` section 6 runs on this branch first and is recorded in this pull request.

## 9. Downstream handoff

The last phase. Default-on and retirement of the `repo-setup` flag are later pull requests (`docs/feature-flags.md`). A facts reason from the override (D10, D11) needs no change here: the row draws whatever reasons the block carries.

## 10. Cross-phase audit record

- 2026-12-12, phasing: every `src/modv2/` change stays in this phase and with its builder (D3, D12); phases 1 and 2 add only daemon and shared code and test fakes.
- 2026-12-13 to 12-17: Plan Validation rounds, D11 and D17 changed sections 4, 7 and 9 and step 6. `phased-plan.md` section 2 lists each round. The text above is current.
