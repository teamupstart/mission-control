# Phase 1: Fresh Add repositories list

## 1. Outcome

A repository cloned into an indexed directory while **Settings > Trust** is open appears in
**Add repositories**, with the "N available" count raised, when the operator returns to the window.
Leaving and re-opening Settings is no longer needed. No feature flag: this is a defect fix.

## 2. Entry criteria

None beyond the merged plan. Runs alongside phase 2.

## 3. Scope and non-goals

In scope: how Trust reads the repository index, and the one doc line that misdescribes it.
Not in scope: other plain `fetchRepos()` callers (Standing instructions, Task sources, and others),
the Dispatch form's own refresh, a server-side file watcher, any trusted-folder behavior.

## 4. Findings and inherited contracts

- `TrustPanel` reads once on mount with a plain read (`src/web/components/TrustPanel.tsx:193-195`).
- A plain read answers from the cached scan and rescans behind it only past the 30 s TTL; a
  `rescan` read waits for a walk started after the call (`src/server/repos.ts:464-507`).
- Dispatch already sends both reads and re-reads on `onCachedReposDropped`
  (`src/web/components/DispatchModal.tsx:2536-2550`); `fetchReposAnswer` keeps the newest scan
  (`src/web/lib/api.ts:1380-1420`).
- `HarnessesPanel` re-reads on window `focus` (`src/web/components/HarnessesPanel.tsx:579-591`).
- No server event fires for an on-disk clone; `repo_index_changed` fires only on directory edits.

## 5. Implementation steps

1. Add `src/web/useIndexedRepos.ts` exporting
   `useIndexedRepos(): { repos: string[] | null; revision: number }`, where `revision` increases
   each time an answer changes `repos`:
   - on mount, call `fetchRepos()` and `fetchRepos({ rescan: true })`; apply whichever answers,
     relying on `fetchReposAnswer`'s newest-scan rule;
   - on window `focus`, and on `visibilitychange` to visible, call `fetchRepos({ rescan: true })`;
   - subscribe to `onCachedReposDropped` and re-run the mount reads;
   - coalesce rescans without dropping one: every rescan the hook sends (mount, focus, visibility,
     drop listener) goes through one queue. While a rescan is in flight, a new trigger only marks
     one rescan as queued; when the in-flight rescan answers or fails, the queued one is sent at
     once. At most one rescan is in flight and at most one is queued. The queued rescan is
     required: the walk already running may have passed the folder a repository was just cloned
     into, and only a rescan sent after the clone is answered by a walk started after it
     (`src/server/repos.ts:464-507`). Keep the rule in a small pure helper,
     `src/web/lib/rescan-queue.ts`, so it is unit-tested without a browser;
   - clean up every listener on unmount, drop a queued rescan, and ignore answers after unmount.
2. In `TrustPanel`, replace the `useEffect` at `:193-195` with `useIndexedRepos()`. Keep
   `repos === null` meaning "Looking for repositories…". Picks of a repository that disappears from
   the list drop out because `candidates` is derived; no extra pruning.
3. Correct `docs/dispatch-and-backlog.md:573-574`: Trust shares the picker's name matching and
   labels (`filterRepos`, `repoOptionLabels`), and refreshes on open and when the window regains
   focus.

## 6. Data, API and compatibility

No schema, route or stored state changes. Each focus can cost one index walk. The client keeps at
most one rescan in flight and one queued, and the server queues walks per scan key, so repeated
focus events cannot stack walks.

## 7. Tests and verification

- New Playwright spec `e2e/specs/trust-add-refresh.spec.ts` with the default daemon fixture:
  open Settings > Trust, read the "available" count, create a repository with `seedRepo` from
  `e2e/fixtures/daemon.ts` inside the fixture's indexed workspace, dispatch a window `focus` event,
  then expect the count to rise by one and the new repository's checkbox to appear in the list named
  "Repositories to add". Select by role and label only. Confirm the spec fails on the current
  build before the fix.
- In the same spec, the event order this phase must not lose: intercept the first
  `/api/repos?rescan=1` request with `page.route`, take the daemon's answer with `route.fetch()`
  before creating the repository, and hold it. Then create the repository with `seedRepo`, dispatch
  a window `focus` event while the answer is held, and only then fulfill the held answer. Expect the
  new repository to appear, delivered by the queued rescan, and expect exactly one more
  `/api/repos?rescan=1` request after the held one. Without the queue the held answer lacks the
  repository and no further rescan is sent, so this test fails.
- New unit test `test/rescan-queue.test.ts` for the pure helper: a trigger while idle sends one
  rescan at once; a trigger while one is in flight sends nothing until it answers, then exactly one;
  three triggers during one in-flight rescan still queue exactly one; a failed in-flight rescan
  still sends the queued one; after dispose nothing more is sent.
- `node --test --import ./test/setup-state.mjs --import tsx test/rescan-queue.test.ts`
- `node --test --import ./test/setup-state.mjs --import tsx test/trust-panel.test.ts`
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, then `npm run build` and the one spec
  under `npm run test:e2e`.

## 8. Merge and exit criteria

The spec passes in CI, existing Trust specs (`trust-batch-add`, `trust-matrix-scroll`,
`trust-workflows-grant`) stay green, and the doc line is corrected.

## 9. Downstream handoff

Phases 3 and 5 rely on `useIndexedRepos` being the only way Trust reads the index, on a focus
re-read triggering a rescan, and on `revision` changing when a rescan finds a different list. They
must not remove the focus or drop-listener behavior, or the queued rescan that keeps a trigger
from being dropped while a scan is in flight.

## 10. Cross-phase audit

- Written first. Shares no files with phase 2: phase 2 edits `src/web/lib/trust.ts` and
  `src/web/lib/api.ts`, not `TrustPanel.tsx` or the new hook.
- Phase 3 audit: phase 3 consumes `useIndexedRepos` unchanged and re-reads folders on `revision`.
- Phase 5 audit: phase 5's first-seen tracking depends on the rescan this hook sends on focus.
