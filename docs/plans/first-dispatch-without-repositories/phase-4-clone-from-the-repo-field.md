# Phase 4: Clone from the Repo field

## 1. Outcome

For every user, not only on a first run, typing or pasting `owner/name` or a GitHub URL into
Dispatch's Repo field offers to clone it: a row shows what the repository is, where it will land
and the trust box, and the primary button becomes **Clone and dispatch**. A repository already on
disk is offered instead of a duplicate. This is option B, behind the `repository-clone` flag.

## 2. Entry criteria

Phase 3 merged: `CloneJobRow`, `useCloneJobs`, `repo-clone-copy.ts` and the trust box rules.

## 3. Scope and non-goals

In scope: the resolve row in the Repo field, the folder change control, **Clone and dispatch** and
**Clone and add to backlog**, the already-on-disk choice, and reopening a form whose clone finished.
Not in scope: the GitHub list and search (phase 5), the first-run card (phase 3), the CLI
(phase 6), attached secondary repositories (a typed reference there keeps today's behaviour).

## 4. Findings and inherited contracts

- From phase 1: `parseGitHubRepositoryReference` and the slug note this row replaces under the
  flag.
- From phase 2: `resolveClone`, `startClone`, `saveCloneDirectory`, `RepoCloneResolution`
  (`onDisk`, `destination` with `collision` and `alternative`, `ownedByViewer`), `RepoCloneJob`.
- From phase 3: `CloneJobRow` in its resolved, running, failed and done states, and the trust
  box's states and copy.
- Every footer action runs through `canSubmit(operation)` and `submit(operation)` in
  `src/web/components/DispatchModal.tsx`; the primary label comes from
  `dispatchOperations[primaryOperation].label` (`:4508`).
- The task row must name a checkout on disk (`resolveTaskRepoRoot`), so the clone completes
  before `submit` runs; no task is filed against a reference.

## 5. Implementation steps

1. **Resolve row.** While the flag is on, when the Repo value parses as a reference and is not an
   indexed repository, call `resolveClone` 300 ms after typing stops (abort the stale request) and
   render `CloneJobRow` resolved under the field, replacing phase 1's slug note.
2. **Destination.** Show the saved folder, or the unsaved suggestion, as `<folder>/<name>` with
   **change**. Changing opens a folder field validated by `saveCloneDirectory` (the operator's first
   confirmation, D3). A `collision: "other"` offers **Clone as `<alternative>`**; `"same-repository"`
   and `onDisk` offer **Use it**, which sets the Repo value to that path and drops the row.
3. **Trust box.** Phase 3's rules for one repository (`trust: "repository"`), or "Covered by the
   trusted folder X" when the destination is covered.
4. **Clone and dispatch.** While the row is resolved, the primary label reads **Clone and
   dispatch** and **Add to backlog** reads **Clone and add to backlog**. Pressing either calls
   `startClone` with the chosen folder and trust, shows the running row, and when the job is
   `done` sets the draft's repository to the destination. With no agent configuration found it
   then runs the same `submit(operation)`. With any found (`agentConfig` not empty), it stops at
   done instead: the row shows the agent-config notice and the primary button reads **Dispatch**
   (or **Add to backlog**), so the notice is read before the first agent loads the repository's
   settings (G6). That is a pause, not a gate: one click continues. A failed or cancelled job leaves the draft untouched with the row's Retry. `canSubmit` is
   satisfied by a resolved row with no clone running.
5. **Closing the form.** The clone keeps running. When the form reopens and a `done` job matches
   the draft's reference, the Repo value becomes the destination path and the row shows done; a
   running job shows its progress row.
6. **Guided mode.** ↵ on the Repo question accepts a resolved reference like a picked repository;
   the clone runs at the final submit.

## 6. Data, API and compatibility

No route, schema or stored data changes. With the flag off the field behaves as in phase 1. The
draft keeps the typed reference as today; no new draft field.

## 7. Tests and verification

- Unit: the row's visibility rule, the primary and backlog labels, `canSubmit` with a resolved row,
  the stop at done when agent configuration is found, and the reopen rule.
- Playwright `e2e/specs/clone-from-repo-field.spec.ts` on a fixture with one indexed repository and
  the fake `gh` from phase 3: a typed slug and a pasted URL resolve; **Clone and dispatch** files a
  task against `<folder>/<name>` when the clone has no agent configuration; a clone with
  `.claude/settings.json` hooks stops at done with the notice and files the task only on
  **Dispatch**; a reference already on disk offers **Use it**; a collision offers
  the alternative; closing mid-clone and reopening shows progress; the flag off shows phase 1's
  note.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then that spec alone.

## 8. Merge and exit criteria

A typed slug becomes a dispatched task in one action on an install with repositories (two when the
clone carries agent configuration, G6); nothing is filed against an uncloned reference; CI is green.

## 9. Downstream handoff

Phase 5's GitHub rows fill the Repo value with `owner/name` and rely on this row for everything
after the pick. Keep the row's entry point a reference string, not a phase-5 type.

## 10. Cross-phase audit

- Against phase 3: reuses its row, hook, trust box and copy; no second row.
- Against phase 5: phase 5 only feeds this row; the clone and submit sequence stays here.
- Against Pixel's `DispatchTrustCard`: untouched; after a clone with an unticked box, a
  Live-delivery refusal still shows that card.
- GitHub Inspector round 1 (revision 5): step 4 dispatched the moment the clone landed, so G6's
  notice was never read on this path; it now stops at done when agent configuration is found.
