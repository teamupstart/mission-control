# Phase 3: Dashboard nudge (FR-03 phase 3b)

Source: [plan.md](plan.md) sections 4.4 and 4.7; index: [phased-plan.md](phased-plan.md). Builder: Jordan. Target merge: 2026-12-22.

## 1. Outcome

When a person starts a task in the dashboard for a repository that has not run setup, the new-task form shows a note naming the repository and what is missing. The note offers three choices: **Start agent setup**, **Not now** (7 days) and **Never for this repository**. Start files a separate setup task and never changes the person's own task. Settings > Dispatch lists repositories marked "never", each with **Ask again**.

## 2. Entry criteria and dependencies

- Starts when phase 1 has merged. Everything this phase reads (the view, the choice route, the never list, the event, the copy and the receipts) is phase 1's.
- **Merges only after phase 2 has merged.** Rebase onto `main` first, so Start files a real task when this lands. Until phase 2 merges, Start answers 503 with the "unavailable" receipt, which the note shows like any refusal.

## 3. Scope and non-goals

In scope:

- `src/web/components/RepoSetupNote.tsx` and its place in `DispatchModal.tsx`;
- the receipt;
- the never list with Ask again in `DispatchSettingsPanel.tsx`;
- the API client functions;
- the `repo_setup_changed` refetch;
- styles;
- one Playwright spec and one static markup test;
- the docs paragraph.

Not here: any server or shared contract change (phases 1 and 2 own them), the resident and ensemble dispatch forms, the board, the task detail, and the CLI (phase 4).

## 4. Repository findings and inherited contracts

- `StandingInstructionsNote` (`src/web/components/StandingInstructionsNote.tsx`) is the pattern. It follows every attached repository, debounces 250 ms, aborts stale reads and renders a `dispatch-wait-note`. It is rendered in `DispatchModal.tsx` just below the machine-level environment notes (`dispatch-env-note`, "Fix in Setup").
- The modal shell supplies the content inset (`.modal { --modal-inset }`, `AGENTS.md`), so a note inside the body needs no inset of its own. This phase adds no modal.
- The status-notice rule (`AGENTS.md`, reference `src/web/components/VoiceCardView.tsx`) decides by what a surface draws; plan 4.4 applies it to the note and to each receipt (step 3).
- Settings > Dispatch is `src/web/components/DispatchSettingsPanel.tsx` (category `dispatch` in `src/shared/settings-registry.ts`). The never list is operational state read from `GET /api/repos/setup/never`, not a `mission_settings` setting, so the setting-onboarding contract does not apply. Confirm the settings inventory tests agree.
- Copy is phase 1's `repoSetupCopy` and `repoSetupReceipt`. The words in plan 4.7 must not be used.
- `useFeatureFlag(REPO_SETUP_FLAG_ID)` gates every piece. With the flag off, nothing renders and nothing is fetched.
- E2E rules: no `data-testid`, select by role and label, fake agents only (`e2e/README.md`). Refusal cases use a fixture with a github.com `origin` and a fake `gh` on the daemon's `PATH` (added beside the fake agents if needed) that answers from a file the spec writes, for filing and launch; the rest use a fixture with no GitHub remote, so the lookup is skipped.

## 5. Implementation steps

1. **Client.** In `src/web/lib/api.ts`, add `fetchRepoSetup(repoRoot, signal)`, `chooseRepoSetup(repoRoot, choice)` and `fetchRepoSetupNever()`, parsed with phase 1's schemas.
2. **Note.** `RepoSetupNote({ repoRoots })`:
   - Follows every attached repository with the 250 ms debounce and aborted stale reads.
   - Renders one row per repository whose `prompt.show` is true, in a `dispatch-wait-note` styled block: the copy line, then the three buttons with Start as the primary.
   - Every label comes from `repoSetupCopy({ repoName, reasons })` with the view's `repoName` and `check.reasons`; Not now's tooltip is its `laterHint`.
   - It rereads a repository's view on each `repo_setup_changed` for it: phase 1 emits it for choices, and phase 2 for every status change of a setup task, by its `repo_setup_tasks` row and never by label. Each read carries a generation; an event bumps it, and a read that returns with an older generation is dropped. So a launch refusal that arrives before or after the read that first names the task still leaves every other open form showing what the refreshed view says: the note returns when the failed task was the only reason it was hidden, and stays hidden (`task-open`) while another setup task is open.
   - Every visit shows it again until a choice is made (D2), so it keeps no per-window "already shown" state.
3. **Choices.**
   - Start posts `start` and replaces the row with the answer's shared `receipt`, plus an Open link whenever the answer carries `task`. That covers a started task, a task filed but held in the backlog (the receipt names the hold), an existing setup task, and a task refused after filing.
   - Not now and Never post their choice, and the row leaves.
   - A refusal (409, 503) shows its receipt in the row, with the pull request link for `open-pr`.
   - After a refused launch, the form that pressed Start keeps the refusal receipt, with its links, in place of the controls until the form closes or the repository leaves it; it does not show the controls again until a new form is opened.
   - A receipt with no link hides on click or through its Dismiss button. A receipt with an Open or pull request link does not hide on click; its link opens its target, and it stays until the form closes or its repository leaves the form.
   - Buttons are disabled while a request is in flight.
   - Nothing touches the form's own fields or its Submit.
4. **Place it** in `DispatchModal.tsx` directly under `StandingInstructionsNote`, with the same `repoRoots`.
5. **Settings list.** In `DispatchSettingsPanel.tsx`, add "Repositories that never show the agent setup note". It lists each repository's name and when it was marked, with **Ask again** (`reset`), and shows an empty state when there are none. It is hidden with the flag off.
6. **Styles** in `src/web/styles.css`, reusing the `dispatch-wait-note` family. Light and dark both legible, no new colors outside the theme tokens.
7. **Docs.** Add the "In the dashboard" section to `docs/repo-setup.md`. No pointer from `docs/dispatch-and-backlog.md`: phase 2 adds the one pointer to the guide.

## 6. Data, API and compatibility

Browser only. It consumes phase 1's routes and event and phase 2's `start`, and adds no route, event, setting or migration.

## 7. Tests and verification

- `e2e/specs/repo-setup-nudge.spec.ts`, with the flag on and fake agents:
  - a fixture repository with no `AGENTS.md` shows the note naming it and the missing pieces;
  - Not now hides it, and it stays hidden after a reload;
  - Never hides it, it appears in Settings > Dispatch, and Ask again brings the note back;
  - Start files a second task (visible on the board) while the person's own task submits unchanged, and the row shows the shared receipt;
  - with the operator's launch hold on, Start shows the receipt naming the hold, with an Open link to the task left in the backlog;
  - once the note shows, the spec commits the three setup files to the fixture's default branch (a commit emits no event, so the note stays); Start then gets 409 `set-up`, whose linkless receipt hides on click; a receipt with an Open link stays on click, and the link opens the task;
  - after the first form's Start, a second form whose reread is held back (`page.route`) still shows the note, and its Start shows the `existing` receipt with an Open link to the first task;
  - with the fake `gh` listing a setup pull request at filing, Start shows the 409 `open-pr` receipt with its pull request link only;
  - with none at filing and one at launch, Start shows the launch refusal (409 `open-pr` with `url` and `task`) with the task's Open link and the pull request link;
  - with the fake `gh` failing at launch, the 503 `unavailable` receipt shows the task's Open link and no pull request link; failing at filing, the 503 receipt has no link;
  - receipts with any link stay on click, and the linkless 503 hides on click;
  - with two forms open on one repository, after the first form's setup task fails to launch, the first keeps its refusal receipt and no controls, and the second shows the note again without a reload, also when its read is held back (a delayed `GET /api/repos/setup` through `page.route`) until after the failure event, and when the task's `agent-setup` label was removed before it failed; then, with the cause cleared, the second form's Start files and launches task B, and the spec retries the failed task through `POST /api/tasks/:id/requeue` and `/dispatch`: its recheck finds B open, and a third open form keeps the note hidden while the first two keep their receipts;
  - this spec verifies the shared receipt rendering and dismissal rule; phase 2's route tests own each individual refusal response, `not-applicable` and `no-commits` included, which render through the linkless path checked above;
  - a set-up fixture, a plain directory and flag off show nothing.
- `test/repo-setup-note.test.ts`, with `renderToStaticMarkup`: the row's markup for one, two and three reasons, each label and the tooltip equal to `repoSetupCopy`'s, and the receipt.
- Commands: `npm run build`, then `npx playwright test e2e/specs/repo-setup-nudge.spec.ts`; `node --test --import ./test/setup-state.mjs --import tsx test/repo-setup-note.test.ts`; `npm run typecheck`, `npm run lint` and `npm run konsistent`. CI runs the full suites.
- Screenshots of the note and the Settings list in light and dark, made in a gitignored folder and attached to the pull request, never committed.

## 8. Merge and exit criteria

All exit criteria in plan section 6.3. Rebased onto phase 2 before merge. If this phase merges after phase 4, the cross-surface pass in `phased-plan.md` section 6 runs on this branch first and is recorded in this pull request.

## 9. Downstream handoff

Phase 4 renders the same copy and receipts from the same shared functions. Nothing in this phase may change their wording. A wording change belongs to `src/shared/repo-setup.ts`, additively, with both surfaces updated in the same pull request.

## 10. Cross-phase audit record

- 2026-12-12, phasing: this phase starts on phase 1 and merges after phase 2, so D5's date holds while phase 2 is in review. The 503 "unavailable" receipt covers the interval.
- 2026-12-12, phasing: the never list reads phase 1's `GET /api/repos/setup/never`, so this phase adds no route.
- 2026-12-13, Plan Validation repair rounds 5 to 7, 10 to 13, 15 and 16, each recorded in `phased-plan.md` section 2: they changed section 4, steps 3 (receipts and their dismissal) and 7 (docs), and the spec cases in section 7. The steps above are the current text.
