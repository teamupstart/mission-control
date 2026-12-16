# Phase 3: First-run card

## 1. Outcome

With the `repository-clone` flag on and no repository indexed, Dispatch, Setup and the empty fleet
lead to one card: **Clone from GitHub** by name or URL, or **My checkouts are elsewhere** (index a
folder). The card asks for the clone folder as a required choice, offers trust in the same click,
shows progress, failure and retry, says what the new repository configures, and hands the checkout
back to the Repo step. A signed-out `gh` gets a one-click **Sign in with gh**. This is option C,
the zero-repository first run Danny hit.

## 2. Entry criteria

Phase 2 merged, and with it phase 1: the reference parser and Repo empty note, and the clone
routes, contracts, event and client helpers.

## 3. Scope and non-goals

In scope: the card in Dispatch and in Setup's Repositories family, the fleet button wording, the
shared clone row and jobs hook, the required folder choice, the trust box, the agent-config notice,
the Setup Clones list, and `gh` sign-in from Setup and the card. Not in scope: the Repo field for
installs with repositories (phase 4), the GitHub list (phase 5), the CLI (phase 6), any change to
Pixel's `DispatchTrustCard` or Trust pane.

## 4. Findings and inherited contracts

- From phase 2: the routes, `RepoCloneConfigView` (`suggested`, `source`), `RepoCloneResolution`
  (`ownedByViewer`, `onDisk`, `destination`), `RepoCloneJob`, `repo_clone_changed`, the client
  helpers, and the caller rule (the dashboard is the operator).
- From phase 1: `parseGitHubRepositoryReference`, the Repo empty note this card replaces under the
  flag, and the anchor `setup/repositories-add`.
- Setup sign-ins pair a catalog remedy `{ kind: "command", purpose: "sign-in", argv }`
  (`src/shared/setup-catalog.ts`, for example `acli-auth`) with a matching `SETUP_SIGN_IN_COMMANDS`
  entry (`src/server/setup/install.ts:116-121`). `gh-auth` is a link remedy today (`:516-527`).
- Repositories family: `src/web/components/RepositoriesPanel.tsx`, required row
  `INDEXED_REPOSITORIES_INFO` (`src/shared/setup-catalog.ts:1053-1064`). Indexed directories are
  edited through the existing repository-index route the panel already calls.
- Trusted folders: `useFeatureFlag("trusted-folders")`; a folder already trusted is visible
  through `fetchTrustedFolders` (shipped with Pixel's plan).
- Modals take their inset from the shell (`AGENTS.md`); a spec opening new modal content calls
  `expectContentClearsBorder` (`e2e/fixtures/modal-inset.ts`).

## 5. Implementation steps

1. **Jobs hook** `src/web/useCloneJobs.ts`: read `fetchCloneJobs`, re-read on
   `repo_clone_changed`, expose jobs by id and by `owner/name`.
2. **Clone row** `src/web/components/CloneJobRow.tsx`: one component for resolved, queued,
   cloning (determinate bar, **Cancel clone**), failed (sentence by error code, **Retry**, the SSO
   authorize link, **Sign in with gh** for `gh-auth`, a Setup link for `gh-missing` and
   `gh-outdated`), and done (destination, "Trusted for Foreman, Workflows and GitHub Inspector" or
   "Covered by the trusted folder X", and the agent-config notice listing
   `.claude/settings.json` and whether it defines hooks, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` and
   `.codex/` with their paths). Above 1 GB it says the form can be closed.
3. **Card** `src/web/components/FirstRunCloneCard.tsx`:
   - **Clone from GitHub:** a field resolved through `resolveClone` 300 ms after typing stops; the
     resolution summary; **Clone**.
   - **My checkouts are elsewhere:** a folder field that adds an indexed directory through the
     existing route, with its refusal sentences; the card leaves once the index holds a repository.
   - **Clone into** (required, D3): preselect `config.suggested`; **Clone** stays disabled until
     the folder is confirmed with **Use this folder** or changed, and confirmation calls
     `saveCloneDirectory`. A saved folder shows with **change**.
   - **Trust box** (D4, G5): with `trusted-folders` on, "Trust every repository in `<folder>`
     (Trusted folders)" (`trust: "folder"`); with it off, "Trust this repository"
     (`trust: "repository"`). Ticked when `ownedByViewer`, unticked otherwise with "You are not a
     member of `<owner>`". Hidden, with "Covered by the trusted folder X", when the folder is
     already covered. Never YOLO merges.
   - On **Clone**, `startClone` and render `CloneJobRow`. A card holding a clone job stays mounted
     when the index gains that repository, so the done row and its notice are not unmounted by the
     clone's own success. On done, hand back with the done row (G6).
4. **Dispatch.** In `DispatchModal.tsx`, while the flag is on and the index holds no repository,
   render the card in the Repo step in Guided and plain modes instead of phase 1's note. On done,
   set the draft's repository to the destination and keep the done row, with its agent-config
   notice, under the Repo field until the form is submitted or closed, so the notice is on screen
   before the first dispatch (G6); Guided resumes at Kind.
5. **Setup.** In `RepositoriesPanel.tsx`, while the flag is on and no repository is indexed, render
   the card above the indexed-directories editor, inside the anchor phase 1 links to. Add a
   **Clones** list of `CloneJobRow`s while any job exists. While the flag is on, whatever the
   index holds, draw a **Clone folder** row at `setup/repositories-clone-folder` (phase 2's
   control): the saved folder, or the suggestion marked "suggested, not saved yet", with
   **change**, which saves through `saveCloneDirectory` and shows its refusal sentences (D3:
   Settings can change it). The Setup card keeps its done row until it is dismissed; after that the
   row stays in the **Clones** list, which shows phase 2's last 20 finished jobs.
6. **Fleet.** With the flag on and no repository, phase 1's fleet **Dispatch** button reads
   **Dispatch your first agent**.
7. **gh sign-in.** While the flag is on, the `gh-auth` row offers the remedy `{ kind: "command",
   purpose: "sign-in", argv: ["gh", "auth", "login", "--web", "--hostname", "github.com"], note }`,
   with the matching `SETUP_SIGN_IN_COMMANDS` entry, run with the same home the `gh auth status`
   probe uses. With the flag off it keeps today's link remedy, so this new control lands behind the
   preview flag like the rest of the phase. Choose the remedy from the flag where the Setup check
   builds the row. The clone row's **Sign in with gh** runs the same Setup action.
8. **Copy** for every sentence above lives in one place (a small `src/web/lib/repo-clone-copy.ts`)
   so phases 4 to 6 reuse it.

## 6. Data, API and compatibility

No new route or stored data. The `gh-auth` remedy changes kind only while the flag is on, which
`test/setup-catalog.test.ts` covers in both states. With the flag off, Dispatch and Setup show
phase 1's notes and today's `gh-auth` link, unchanged. Installs with any
repository never see the card (D5).

## 7. Tests and verification

- Unit: the card's visibility rule, the folder confirmation gate, the trust box's three states, and
  the copy for every error code; `test/setup-catalog.test.ts` for the sign-in remedy with the flag
  on and off.
- Extend the fake `gh` in `e2e/fixtures/fake-agents.ts` with `repo view` answers per repository,
  `repo clone` performed as a `git clone` of a fixture bare repository with progress lines,
  `api user` and `api user/orgs`, plus scripted failures (`not-found`, SSO, slow clone).
- Playwright `e2e/specs/first-run-clone-card.spec.ts` on an empty-index fixture: the card in
  Dispatch and in Setup; the required folder; a clone that lands, trusts the folder and hands back
  to the Repo step, after which a default ship dispatch is accepted; cancel; a failure with Retry;
  the SSO link; the not-member unticked box; the agent-config notice, still under the Repo field
  after the hand-back; the Setup **Clone folder** row and its change control on an index that
  already holds a repository; **Sign in with gh** in Setup's `gh-auth` row and in a failed clone
  row, each starting the Setup sign-in action (the fake `gh` records the `auth login --web` call);
  the fleet's **Dispatch your first agent** button; `expectContentClearsBorder`.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then that spec alone.

## 8. Merge and exit criteria

A new user can go from an empty install to a running first session without leaving the app; with
the flag off nothing differs from phase 1; CI is green.

## 9. Downstream handoff

Phases 4 and 5 reuse `CloneJobRow`, `useCloneJobs` and `repo-clone-copy.ts`, and add no second row
or copy source. The card stays the only surface that requires the folder confirmation.

## 10. Cross-phase audit

- Against phase 1: replaces its Repo empty note only while the flag is on.
- Against phase 2: uses only its routes and contracts; folder trust goes through `trust: "folder"`.
- Against phase 4: the Repo field's resolve row is `CloneJobRow` in its resolved state.
- Against phase 2 (D3 final audit): the **Clone folder** row draws phase 2's
  `repository-clone-folder` control, so settings search finds it; it is the Settings home of the
  folder after the first run, and `mctl clone` points there.
- Reconciled with the plan: revision 2's G6 said "a link to read them in Files". The Files viewer
  belongs to a session, and a fresh clone has none, so the notice lists the paths, as revision 3's
  G6 now says.
- GitHub Inspector round 1 (revision 5): the card no longer unmounts its done row when the clone
  lands, and the hand-back keeps the notice under the Repo field (G6); the `gh-auth` command remedy
  is gated on the flag, so sections 6 and 8 hold; the spec now covers the Clone folder row, gh
  sign-in and the fleet button.
