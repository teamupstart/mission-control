# Phase 5: GitHub group in the picker

## 1. Outcome

Dispatch's Repo list gains an **On GitHub** group under **On this machine**: the signed-in
account's recently pushed repositories when the list opens, and a scoped search as the user types.
Picking a row hands it to phase 4's clone row. It is built never to index or page through GitHub,
never to slow the local list, and to stay inside GitHub's rate limits (plan section 7.1). This is
option A, behind the `repository-clone` flag.

## 2. Entry criteria

Phase 4 merged: the Repo field's resolve row accepts a reference string.

## 3. Scope and non-goals

In scope: `GET /api/github/repositories`, its cache, joins, budget and SSO notes, the grouped list
in Dispatch's `RepoCombobox`, and the scale tests. Not in scope: GitHub Enterprise, listing every
repository of an organization, a "load all" control, any change to the Trust pane's use of
`RepoCombobox`.

## 4. Findings and inherited contracts

- From phase 2: `viewer.ts` (login and organizations, cached), the `onDisk` comparison in
  `resolve.ts`, the caller rule, `classifyGitHubSsoRefusal`, the router module.
- From phase 4: a reference string in the Repo value opens the resolve row.
- `RepoCombobox` (`src/web/components/RepoCombobox.tsx`) is also used by Trust's **Add
  repositories**; it draws a list only when there are matches and labels rows by folder name.
- The repository list is already cached stale-while-refresh (`listRepos`, `src/server/repos.ts`);
  this phase uses the same pattern for GitHub answers.

## 5. Implementation steps

1. **Route** in `src/server/repo-clone/github-list.ts`, `GET /api/github/repositories?q=`, behind
   the flag:
   - **No `q`:** one `gh api graphql` call for `viewer.repositories(first: 30, affiliations: [OWNER,
     COLLABORATOR, ORGANIZATION_MEMBER], orderBy: {field: PUSHED_AT, direction: DESC})` with name,
     owner, privacy, fork, archive, push time and disk usage, plus `rateLimit { remaining resetAt }`.
     Cached 10 minutes per login, answered from the cache and refreshed behind it.
   - **`q` of 2 or more characters:** one GraphQL `search(type: REPOSITORY, first: 20)` scoped to
     the viewer's login and organizations with an `in:name` match. Cached 5 minutes per query;
     identical in-flight queries joined.
   - Every answer marks `onDisk` with phase 2's comparison (folder-name candidates only), carries
     `paused: { until } | null` (set when `remaining` falls under 50) and per-organization SSO
     notes, and has an 8-second timeout. Add `fetchGitHubRepositories` to `src/web/lib/api.ts`.
   - Update `test/fixtures/route-surface.json` for the new route (`MISSION_UPDATE_ROUTE_SURFACE=1`),
     as phase 2 does for its six.
2. **Grouped list.** Give `RepoCombobox` an optional `remote` prop; only Dispatch passes it, so the
   Trust pane is unchanged. With it, the list draws **On this machine** first from the existing
   repository list, with no wait, then **On GitHub** with "signed in as `<login>`", at most 8 rows
   and "keep typing to narrow" beyond, badges for private, fork and archived, and "clone to
   `<folder>/<name>`" or "already on disk" per row.
3. **Requests.** Fetch the recent list once per open; search 300 ms after typing stops, aborting the
   previous request; no request under 2 characters. Show a loading row, an error row (with
   **Sign in with gh** or the SSO link from `repo-clone-copy.ts`), or "GitHub search paused until
   `<time>`", each inside the GitHub group only.
4. **Pick.** Choosing a GitHub row sets the Repo value to `owner/name`, which phase 4's row
   resolves. Choosing an "already on disk" row sets the local path.

## 6. Data, API and compatibility

One new read-only route; no stored data. With the flag off the combobox renders as today. The
Trust pane never passes `remote`.

## 7. Tests and verification

- `test/github-repositories-route.test.ts` with a fake `gh`: one call per cache window, joined
  in-flight queries, the paused state, SSO notes, timeout, flag off 404.
- `test/route-surface-oracle.test.ts` with the updated fixture.
- Browser-logic unit test of the request rules: at most one GitHub call per open, debounce, abort,
  no call under 2 characters, and the local group rendered before any GitHub answer.
- Extend the fake `gh`'s `api graphql` branch for `viewer.repositories` and `search` with a
  scripted `rateLimit`.
- Playwright `e2e/specs/github-group-in-picker.spec.ts`: recent rows on open, search narrowing, a
  pick handing off to the clone row, the paused row, and the Trust pane's combobox unchanged.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then that spec alone.

## 8. Merge and exit criteria

The GitHub group never delays the local list in tests or the spec, stays within the call budget,
and hands off to phase 4; CI is green.

## 9. Downstream handoff

Phase 7 documents the group. Later work may page further results, but must keep the budget tests
and the "local first" rule.

## 10. Cross-phase audit

- Against phase 2: reuses `viewer.ts` and the `onDisk` comparison; no second identity cache.
- Against phase 4: only feeds a reference string.
- Against Pixel's Trust pane: `remote` is opt-in, so **Add repositories** is unchanged.
- GitHub Inspector round 1 (revision 5): the route-surface fixture update and oracle test were
  missing here, though phase 2 lists them for its routes; added.
