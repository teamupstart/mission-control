# Phase 4: Dispatch trust card

## 1. Outcome

With the `trusted-folders` flag on, the dispatch form fixes missing trust in place instead of
sending the operator to Settings. When missing trust would block or hold the task, a card offers
**Trust ~/code (N repositories)** (when the repository sits in an indexed folder) and **Trust only
this repository**. This is design C's Dispatch card. It never blocks a dispatch itself.

## 2. Entry criteria

Phase 2 merged (routes, client helpers, `TRUSTED_FOLDER_GRANTS`, `indexedRootFor`). Runs alongside
phase 3.

## 3. Scope and non-goals

In scope: the dispatch form's refusal rendering, a pre-submit autopilot check, a per-repository
trust route, and tests. Not in scope: the Trust pane (phase 3), the Guided dispatch rail, any
change to which repositories Dispatch lists, the Workflows **Turn on Live delivery** door (the
machine switch stays a Settings decision).

## 4. Findings and inherited contracts

- The Live-delivery block is known only after the POST answers 409 with
  `fix: "workflow-repo-trust"` (`src/shared/workflow.ts:3871-3890`,
  `src/server/workflows/manager.ts:1342-1373`, `src/server/routes.ts:886-890`). The form stores it in
  `error` with `fix` (`DispatchModal.tsx:1475-1480`) and renders the door at `:3953-3971` from
  `WORKFLOW_LAUNCH_FIX_DOORS` (`src/web/lib/workflow-fix.ts:19-36`). Two refusal points: create
  refused (nothing saved) and "saved, but" (task saved, launch refused) at `:2904-2909`.
- `WorkflowSummary` has no delivery mode (`src/shared/workflow.ts:4236-4251`), so Live delivery
  cannot be detected before submit. This phase keeps the card on the refusal path for that case.
- The form has no Foreman allowlist; App passes only `foremanEnabled` (`App.tsx:6495`) while it
  already holds Foreman's config (`App.tsx:3711-3719`). Per-repository autopilot trust is
  `taskReposAllowlisted` / `missingTaskRepoRoots` (`src/shared/allowlist.ts:45-67`); the notice copy
  lives in `src/web/lib/backlog-copy.ts:125-189`.
- "Add to backlog" is `submit(false)`; autopilot is the per-task "Allow backlog autopilot" switch
  bound to `draft.enabled` (`DispatchModal.tsx:3728-3745,4000-4022`).
- Existing spec: `e2e/specs/dispatch-live-delivery-trust-link.spec.ts` (door click and the
  machine-switch case).

## 5. Implementation steps

1. **Route.** Add `POST /api/trust/repositories { path }` to phase 2's router module, flag-gated:
   resolve with `resolveTaskRepoRoot`, refuse a non-repository, and refuse a root that fails phase
   2's `broadAllowlistEntryRefusal` (for example a repository at home or above), so this new writer
   keeps guard rail 3 like every other. Then check every list in `TRUSTED_FOLDER_GRANTS` that lacks
   the root against the 500-entry cap before writing any, and only then append it, with the same
   post-save closures and `settings_config_changed` emits as phase 2. Add `trustRepository(path)` to
   `src/web/lib/api.ts`. Update `test/fixtures/route-surface.json`.
2. **Props.** Pass Foreman's `repoAllowlist`, `mode` and `autoBacklog` from App into the dispatch
   form, next to `foremanEnabled`.
3. **Card component** `DispatchTrustCard` (in `src/web/components/`): given the repository, the
   indexed roots (from `useRepoIndex`, read only while the card can show) and the repository list, it shows the reason sentence and up to two buttons.
   **Trust ~/x (N repositories)** appears when `indexedRootFor` finds a root that passes phase 2's
   validation (the daemon still decides); N counts indexed repositories under it. **Trust only this
   repository** calls `trustRepository`. Show the daemon's refusal sentence inline on failure.
4. **Refusal path (Live delivery).** When the flag is on and `error.fix === "workflow-repo-trust"`,
   render the card in place of the **Grant it in Trust** door. After a trust write succeeds: if
   nothing was saved, clear the error and keep the draft so **Dispatch** works on the next press;
   if the task was saved, replace the error with "Trusted. The saved task can launch from the
   backlog." With the flag off, the door renders as today.
5. **Pre-submit path (autopilot hold).** When the flag is on, Foreman is enabled and live with
   autopilot on, the draft is headed for the backlog with "Allow backlog autopilot" on, and
   `missingTaskRepoRoots` is non-empty for the draft's repositories, show the card under the
   autopilot switch with the existing notice sentence ("Autopilot cannot schedule this task: X is
   not trusted for Foreman. Manual launch still works."). It hides as soon as the allowlist covers
   the repositories. It never disables a button.
6. **Accessibility.** The card is a labelled group; buttons have full names (including the folder
   path and count); focus stays in the dialog after a trust write.
7. **Styles.** Put the card's CSS beside the dispatch form's existing rules in
   `src/web/styles.css`, not in the Trust block phase 3 edits, so the two phases merge cleanly.

## 6. Data, API and compatibility

One new route, same stored lists. The door table keeps its `workflow-repo-trust` entry for the
flag-off path. No change to the dispatch POST.

## 7. Tests and verification

- Unit: the card's visibility rule (autopilot on and off, Foreman dry-run, covered and uncovered
  repositories, attached repositories), the button set with and without an indexed root, and the
  route: resolve; non-repository refusal; broad-entry refusal for a repository root at or above
  home and for one containing a Mission Control root; append; one list full refuses and leaves all
  three lists unchanged; emits.
- New Playwright spec `e2e/specs/dispatch-trust-card.spec.ts`, flag on: a Live-delivery workflow
  refusal shows the card; **Trust only this repository** writes the three allowlists (checked with
  `expect.poll`) and the next **Dispatch** is not refused. With Foreman live and autopilot on,
  choosing **Add to backlog** for an untrusted repository shows the card before submit; **Trust
  ~/workspace (2 repositories)** hides it and the Foreman allowlist holds the folder. Keep
  `dispatch-live-delivery-trust-link.spec.ts` green as the flag-off case; phase 6 pins its flag off
  explicitly when the default changes.
- Run touched unit files alone with the preload, `test/route-surface-oracle.test.ts`,
  `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, both specs.

## 8. Merge and exit criteria

Both card paths are covered end to end; the flag-off door is unchanged; CI green.

## 9. Downstream handoff

Phase 6 turns the flag to default-on, which makes this card the default; it relies on the card
never blocking a dispatch. `POST /api/trust/repositories` is the server-side way to trust one
repository with the Add set; later work may move the Trust pane's add onto it but this plan does
not.

## 10. Cross-phase audit

- Against phase 2: uses its router module, `broadAllowlistEntryRefusal`, the all-lists-first cap
  check and list-append logic, and `indexedRootFor` from `src/shared/trusted-folders.ts`.
- Against phase 3: no shared files. Folder paths are shown as the index view's `path` (for
  example `~/code`), the same form the Trust pane groups use.
- Phase 6 audit: default-on needs no change here.
