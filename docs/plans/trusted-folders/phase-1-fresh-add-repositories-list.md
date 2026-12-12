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
     coalesce: skip a new rescan while one is in flight;
   - subscribe to `onCachedReposDropped` and re-run the mount reads;
   - clean up every listener on unmount and ignore answers after unmount.
2. In `TrustPanel`, replace the `useEffect` at `:193-195` with `useIndexedRepos()`. Keep
   `repos === null` meaning "Looking for repositories…". Picks of a repository that disappears from
   the list drop out because `candidates` is derived; no extra pruning.
3. Correct `docs/dispatch-and-backlog.md:573-574`: Trust shares the picker's name matching and
   labels (`filterRepos`, `repoOptionLabels`), and refreshes on open and when the window regains
   focus.

## 6. Data, API and compatibility

No schema, route or stored state changes. Each focus can cost one index walk; the server queues
walks per scan key, so repeated focus events cannot stack walks.

## 7. Tests and verification

- New Playwright spec `e2e/specs/trust-add-refresh.spec.ts` with the default daemon fixture:
  open Settings > Trust, read the "available" count, create a repository with `seedRepo` from
  `e2e/fixtures/daemon.ts` inside the fixture's indexed workspace, dispatch a window `focus` event,
  then expect the count to rise by one and the new repository's checkbox to appear in the list named
  "Repositories to add". Select by role and label only. Confirm the spec fails on the current
  build before the fix.
- `node --test --import ./test/setup-state.mjs --import tsx test/trust-panel.test.ts`
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, then `npm run build` and the one spec
  under `npm run test:e2e`.

## 8. Merge and exit criteria

The spec passes in CI, existing Trust specs (`trust-batch-add`, `trust-matrix-scroll`,
`trust-workflows-grant`) stay green, and the doc line is corrected.

## 9. Downstream handoff

Phases 3 and 5 rely on `useIndexedRepos` being the only way Trust reads the index, on a focus
re-read triggering a rescan, and on `revision` changing when a rescan finds a different list. They
must not remove the focus or drop-listener behavior.

## 10. Cross-phase audit

- Written first. Shares no files with phase 2: phase 2 edits `src/web/lib/trust.ts` and
  `src/web/lib/api.ts`, not `TrustPanel.tsx` or the new hook.
- Phase 3 audit: phase 3 consumes `useIndexedRepos` unchanged and re-reads folders on `revision`.
- Phase 5 audit: phase 5's first-seen tracking depends on the rescan this hook sends on focus.
