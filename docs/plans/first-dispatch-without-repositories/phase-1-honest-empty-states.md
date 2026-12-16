# Phase 1: Honest empty states

## 1. Outcome

A new user with no repositories is told where to go instead of meeting an empty field. The Repo
step says that nothing is indexed and links Setup's repository row. A typed slug or GitHub URL is
explained before submit, not refused after. A disabled Dispatch button names what is missing. The
empty fleet offers Dispatch and repository setup. The setup banner opens the failing row, not just
the Setup page. These are defects in today's first run, so the phase ships without a flag.

## 2. Entry criteria

None beyond the planning pull request. Phase 2 waits for this phase, because its resolve parses through this phase's parser.

## 3. Scope and non-goals

In scope: the reference parser, the Dispatch Repo empty and slug notes, the disabled-button reason,
the fleet empty state, and the banner deep link. Not in scope: cloning (phases 2 to 6), the
Live-delivery refusal (Pixel's shipped `DispatchTrustCard`), the Setup **Run in a terminal**
button, and any change to what Dispatch lists.

## 4. Findings and inherited contracts

- The Repo hint is `${repos.length} repos found - type to filter`, and Guided mode replaces it
  with the question (`src/web/components/DispatchModal.tsx:3327-3338`). With zero repositories the
  combobox draws no list (`RepoCombobox.tsx`, matches only).
- Every footer action is enabled through `canSubmit(operation)`; the primary button's tooltip is
  "Provision a worktree and launch the agent now (⌘/Ctrl+Enter)" whatever is missing
  (`DispatchModal.tsx:4488-4503`).
- The fleet empty state lives in `src/web/App.tsx:6430-6445` ("No agent sessions detected").
  `useIndexedRepos()` (`src/web/useIndexedRepos.ts`) gives a current repository list.
- The banner links `#/settings/setup` with no anchor (`src/web/components/SetupBanner.tsx:54`); the
  banner view already carries `attentionRowIds` (`src/shared/setup-banner.ts:49-54`), every Setup
  row has `data-anchor={setupRowAnchor(row.rowId)}` (`SetupPanel.tsx:971`), and
  `#/settings/<category>?anchor=<id>` already performs the settings jump (`App.tsx:1117-1125`).
- `parseGitHubRemoteUrl` (`src/shared/github-repository.mjs:24-43`) reduces github.com URLs and
  `git@github.com:` forms; it does not accept a bare `owner/name`. Its tests are
  `test/github-repository.test.ts`.

## 5. Implementation steps

1. **Parser.** Add `parseGitHubRepositoryReference(text)` to `src/shared/github-repository.mjs`
   (with its `.d.mts` types if the module has them): trim; accept `owner/name`,
   `github.com/owner/name`, and what `parseGitHubRemoteUrl` accepts; for an `https://github.com`
   URL keep only the first two path segments, so a copied `/tree/main/...` URL works; drop a
   trailing `.git` or `/`; refuse other hosts, any URL carrying credentials, a local path (leading
   `/`, `~` or `.`), and names outside GitHub's owner and repository character rules. Returns
   `{ owner, repo }` (`GitHubRepositoryIdentity`, as `parseGitHubRemoteUrl` returns) or `null`.
2. **Repo empty note.** In `DispatchModal.tsx`, when the index answered with zero repositories (not
   loading, not unavailable), render one `dispatch-wait-note`-style line under the Repo field in
   both Guided and plain modes: "No repositories on this machine yet." with a link **Set up
   repositories** to `#/settings/setup?anchor=setup/repositories-add`. The plain hint reads
   "0 repos found" alone.
3. **Slug note.** When the typed value is not an indexed repository and
   `parseGitHubRepositoryReference` returns a reference, show under the field: "That is a GitHub
   repository. Mission Control dispatches into a checkout on this machine." with the same link.
   Nothing changes on submit; the server's refusal stays the backstop.
4. **Disabled reason.** Derive the primary and **Add to backlog** tooltips from the same inputs as
   `canSubmit`: "Choose a repository first" when the repository is empty, "Describe the task first"
   when the task is empty, otherwise today's wording. One helper beside `canSubmit`, so the reason
   and the disabled state cannot disagree.
5. **Fleet empty state.** Under "No agent sessions detected", add a **Dispatch** button that opens
   the form the topbar button opens, and, when `useIndexedRepos()` holds no repository, a **Set up
   repositories** link to the same anchor. Keep the existing sentences.
6. **Banner deep link.** In `SetupBanner.tsx`, link **Open Setup** to
   `#/settings/setup?anchor=<setupRowAnchor(first attention row)>` when the view has one, and to
   `#/settings/setup` otherwise. Make sure the jump highlights the row it scrolls to, using the
   existing jump's highlight if it has one, or the class the settings search uses.

## 6. Data, API and compatibility

No route, schema, setting or stored data changes. Browser copy and one shared pure function.

## 7. Tests and verification

- Unit: `test/github-repository.test.ts` covers every accepted and refused form, including a
  `/tree/main` URL, credentials in a URL, a GitLab URL, `~/code/x` and a bare name.
- Unit: the tooltip helper's reasons, and the banner's link with and without attention rows.
- Playwright `e2e/specs/first-run-empty-states.spec.ts`, on a fixture daemon whose index points at
  an empty directory: the empty note and link in Guided and plain modes, the slug note for
  `acme/widgets` and a URL, the disabled reasons, the fleet buttons, and the banner opening the
  repository row. Select by role and label only.
- `node --test --import ./test/setup-state.mjs --import tsx test/github-repository.test.ts`;
  `npm run typecheck`; `npm run lint`; `npm run konsistent`; `npm run build`; then the one spec
  with `npx playwright test e2e/specs/first-run-empty-states.spec.ts`. CI runs the full suites.

## 8. Merge and exit criteria

The spec passes; an install with repositories shows the Repo field and fleet exactly as before;
CI is green.

## 9. Downstream handoff

Phases 3 to 6 parse through `parseGitHubRepositoryReference` and must not change its accepted
forms without updating its tests. Phase 3 replaces this phase's empty note with the first-run card
while the `repository-clone` flag is on; with the flag off this phase's note stays. Phase 4 replaces
the slug note with the resolve row while the flag is on.

## 10. Cross-phase audit

- Against phase 2: no shared files; phase 2 imports the parser and therefore merges after this phase (audit: an earlier draft ran the two concurrently).
- Against phase 3: phase 3 owns the card that replaces step 2's note and the Setup row remedy; the
  anchor `setup/repositories-add` is the one both link to.
- Against phase 4: phase 4 replaces step 3's note under the flag; the note's copy stays the
  flag-off path.
