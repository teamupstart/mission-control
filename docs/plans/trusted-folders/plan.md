# Trusted folders: trust every repository in a folder such as ~/code

Status: approved, planning only; nothing here is implemented. Every review answer is applied,
including the Trust pane design (B + C), which Jordan settled in the session on 2026-12-12. The
implementation phases are in [phased-plan.md](phased-plan.md).

## Goal

A user who keeps their repositories in one folder (for example `~/code`) should not have to add
each one in **Settings > Trust** before Mission Control's automation works there. They trust the
folder once; every repository in it, including ones cloned later, is trusted "on a base level".

Source: Danny Brown's thread in #mission-control, 2026-12-11
(https://upstart.slack.com/archives/C0BSM5KRR1Q/p1797003346557079), read as data, and Jordan's
answer in it: "a default-on setting that auto-trusts everything in a particular directory, such
as ~/code. So once you add ~/code as a trusted repo, it'll be auto-indexed and trusted on a base
level."

Out of scope: GitHub OAuth, picking remote repositories that are not on disk, cloning on dispatch,
and any change to the headless workflow policy `workflows.autoTrustRepos`.

## What the code does today

Checked against the code at `797cfba87`. Where the thread or a doc disagrees, the code wins, and
two of the thread's premises do not hold as stated.

### Dispatch never filters by trust

- Guided and Freeform dispatch both offer **every indexed repository** through `RepoCombobox`, and
  both accept a typed path (`src/web/components/DispatchModal.tsx:2940-2965`,
  `src/web/lib/guided-dispatch-steps.ts:63-73`). Neither reads an allowlist. Guided dispatch is
  not limited to repositories with trust grants.
- Dispatch rescans on every open (`DispatchModal.tsx:2541-2550`), so a fresh clone in an indexed
  folder is listed the next time the form opens.
- Freeform takes no repository URL or slug: the server resolves only a local main checkout
  (`src/server/routes.ts:10468-10474`, `src/server/repos.ts:775-803`). That stays out of scope.

Missing trust shows up **after** dispatch:

| Without this grant | What happens | Where |
|---|---|---|
| Foreman | Backlog autopilot skips the task ("Autopilot cannot schedule this task: X is not trusted for Foreman. Manual launch still works."); Foreman drafts replies instead of sending them | `src/server/foreman/backlog-machine.ts:355-369`, `src/server/foreman/verdict.ts:746-753`, `src/web/lib/backlog-copy.ts:125-189` |
| Workflows | A workflow bound with Live delivery is refused at dispatch ("This workflow uses Live delivery, which is not granted for this repository", with a **Grant it in Trust** door); the built-in No-Mistakes Review falls back to preview; Commands do not run | `src/shared/workflow.ts:3869-3887`, `src/server/workflows/manager.ts:1370-1373`, `:2834-2838` |
| GitHub Inspector | Reviews are recorded as drafts and nothing is posted | `src/server/inspector/worker.ts:779-780` |
| YOLO merges | Merges are blocked as not allowlisted | `src/shared/shipping.ts:262-279` |

So the friction Danny hit is real, but its cause is the per-repository grants that automation
needs, not the dispatch list.

### Discovery already walks folders, and grants nothing

- **Settings > Setup > Repositories** saves the indexed directories. A new install indexes
  `~/workspace`, `~/code`, `~/dev` and `~/upstart` (`src/shared/repo-index.ts:5-10`), at any
  depth unless `MISSION_REPOS_MAX_DEPTH` limits it (`src/server/repos.ts:51-56`). The walk stops
  at repository boundaries, skips hidden folders except `.bare`, skips dependency folders, and
  does not follow descendant symlinks (`src/server/repos.ts:366-413`). The root itself is
  resolved through symlinks (`:420-422`).
- The panel says "Indexing offers a checkout; it grants nothing. Trust stays separate."
  (`src/web/components/RepositoriesPanel.tsx`). Indexed roots at or above home are refused
  (`src/server/repo-index-config.ts:64-104`).

### Four allowlists, one prefix matcher, and a folder entry already works

- Trust is a view over four allowlists: `foreman.repoAllowlist`, `workflows.repoAllowlist`,
  `inspector.repoAllowlist` and `shipping.repoAllowlist`. Trust keeps only a staged list of
  its own (`UiConfig.trustStaged`). Adding a repository grants Foreman, Workflows and GitHub
  Inspector, and leaves YOLO merges off (`DEFAULT_ADD_GRANTS`, `src/web/lib/trust.ts`).
- Every gate asks one matcher, `cwdAllowlisted` / `repoAllowlisted` in `src/shared/allowlist.ts:20-27,94-100`:
  a boundary prefix test on the session's working directory **or** its repository root. An entry
  naming a **folder** therefore already covers every repository nested under it, at any depth,
  plus every worktree of those repositories wherever it lives. The matcher's own comment calls
  this intended (`allowlist.ts:73-89`), and `mctl trust revoke` already reports when a broader
  entry still covers the repository (`src/cli/trust.ts:160-168`).
- What is missing is the product around it. The Trust pane cannot add a folder:
  `/api/repos/resolve` refuses a path that is not a git repository (`src/server/routes.ts:4880-4890`).
  `trustRows` compares entries exactly, so a folder entry would be drawn as its own row, and its
  repositories as untrusted candidates (`src/web/lib/trust.ts:67-70`). And no allowlist guards
  against an entry at or above home.

### No agent can grant trust over MCP today

The thread says an agent can already clone a repository and add it to trust over MCP. The code
says otherwise:

- No MCP tool writes an allowlist. `mission_settings` refuses every allowlist key, as well as
  `trust.grants` and `workflows.autoTrustRepos`, for reads and writes alike. They are
  operator-only (`src/server/session-settings-protected.ts:38-49`).
- An agent **can** add an indexed directory (`repoIndex.directories` is an ordinary settable key),
  clone into any folder it can write, and file a task by absolute path with `create_task`, which
  checks no trust (`src/server/task-repository-preparation.ts:21-73`).
- That makes one rule load-bearing for this plan: **the index must never grant trust**, because
  agents can edit the index. The direction runs only from trust to the index.

### The headless policy is a different control

`workflows.autoTrustRepos`, labelled **Trust repositories Claude Code starts in**
(`src/web/components/WorkflowSettingsPanel.tsx:839`), appends one repository at a time to the
**Workflows** allowlist only. It fires when a Claude Code home session first registers there,
never for a dispatched agent (`src/server/home-dispatch/trust.ts:29-55`,
`src/server/home-dispatch/sessions.ts:318-324`). New installs ship it on; existing installs read it
as off. It already skips a repository a parent entry covers (`trust.ts:37`), so it composes with
folder entries. This plan does not change it.

"Mission Control MCP trust" in `docs/configuration.md` is unrelated as well: it makes Claude Code,
Codex and Gemini auto-approve Mission Control's own MCP tools (`src/server/setup/mcp-trust.ts`).

### Why "Add repositories" goes stale

`TrustPanel` reads the index once, on mount, with a plain read (`src/web/components/TrustPanel.tsx:193-195`).
A plain read answers from the cached scan and starts a rescan behind it once the scan is older
than 30 seconds (`src/server/repos.ts:489-505`). So a repository cloned while Settings is open is
missing until the panel mounts again, by which time the rescan that first read started has landed.
That is exactly the reported symptom: leave and return, and "available" is one higher. Nothing
else refreshes it: no focus listener, no `onCachedReposDropped` subscription, and the server sends
no event for an on-disk clone (`repo_index_changed` fires only when the indexed directories change).
`docs/dispatch-and-backlog.md:573-574` says Trust reuses the dispatch picker. It reuses only
`filterRepos` and `repoOptionLabels`, not the picker's refresh.

## Proposal

### The model: a trusted folder is a folder entry in three allowlists

Trusting `~/code` writes its resolved path into the **Foreman**, **Workflows** and **GitHub
Inspector** allowlists: the same three grants **Add repositories** gives a repository today
(`DEFAULT_ADD_GRANTS`). Every gate already honours such an entry through the shared matcher.
Revoking removes it from all three.

Why this model and not a separate folder list consulted at each gate, or a reconciler that copies
each discovered repository into the allowlists:

- **No new gate and no second source of truth.** The four allowlists stay the only record of who
  may act where. Trust stays a view that can write to what it shows, as its header comment
  promises.
- **Instant and complete.** A repository is covered the moment it exists on disk, before any
  scan. Nothing is written per repository, so a removed repository leaves nothing behind and the
  500-entry cap is not consumed.
- **Small.** The daemon gains a validated way to add and remove a folder entry, and the dashboard
  learns to draw folder entries and the repositories they cover.

```mermaid
flowchart LR
  subgraph Before
    A1[Operator] -->|adds each repo| T1[Trust pane]
    T1 -->|one entry per repo| L1[(Foreman, Workflows and Inspector allowlists)]
    L1 --> G1[Gates: autopilot, Foreman, Live delivery, Commands, reviews]
  end
  subgraph After
    A2[Operator] -->|trusts ~/code once| T2[Trust pane]
    T2 -->|POST /api/trust/folders| D2[Daemon validates folder]
    D2 -->|one folder entry| L2[(Foreman, Workflows and Inspector allowlists)]
    D2 -->|adds if missing| I2[(Indexed directories)]
    L2 --> G2[Same gates, unchanged matcher]
    I2 -.->|lists covered repos, never grants| T2
  end
```

### What "trusted on a base level" means

| | Indexed only (today) | Covered by a trusted folder (new) | Own grant in the matrix (today) |
|---|---|---|---|
| Listed in Dispatch, Guided and Freeform | yes | yes | yes |
| Backlog autopilot may launch its tasks | no | **yes** | with Foreman |
| Foreman sends answers live | no, drafts | **yes** | with Foreman |
| Live-delivery workflows launch and type repairs | refused at dispatch | **yes** | with Workflows |
| Workflow Commands run branch-authored code | no | **yes, when Commands are on** (‡ warning) | with Workflows |
| GitHub Inspector posts reviews under your GitHub account | drafts only | **yes** | with GitHub Inspector |
| YOLO merges | no | **no** | with YOLO merges |

Decided: a folder grants what **Add repositories** grants, Foreman, Workflows and GitHub
Inspector. It never grants **YOLO merges**, which stays a per-repository cell: clicking it on a
covered row writes that repository's own entry, as it does today. Because Inspector is in the
set, Inspector reviews in a covered repository are posted under the operator's GitHub account.

### Coverage rules

- **Depth.** Decided: nested at any depth, which is what the matcher and the index already do.
  `~/code/tools/cli` is covered by `~/code`. No matcher change.
- **A repository added later** (cloned in a terminal, by a script, or by an agent) is covered
  the moment its directory exists. It appears in Trust on the next re-read (phase 1), tagged
  **new** (phase 5). There is no inbox notice.
- **A repository removed from disk** drops out of the covered list on the next scan. Nothing was
  written for it. If it also held its own grants, its row behaves as today.
- **The folder is a symlink** (`~/code` links to `/Volumes/dev/code`): the entry stores the
  resolved path, so trust stays on that real folder. Re-pointing the link later does not move
  trust. The folder row then warns that `~/code` now resolves somewhere else.
- **A symlink inside the folder** that points to a repository elsewhere does not bring the target
  into trust: the gates compare the repository's real path, and the index does not follow
  descendant symlinks. Trust that repository on its own, or its real folder.
- **Working directory inside the folder.** A session whose working directory is inside a trusted
  folder is covered even when its repository lives elsewhere. This is the existing working-directory
  rule in `repoAllowlisted`, and it is stated here so nobody is surprised by it.
- **Worktrees** of a covered repository are covered wherever they live, through the repository root.

### Choosing, showing, changing and revoking a folder

How the chosen design (B + C, below) handles each:

- **Choose.** Each indexed directory that exists is a group in **Add repositories** with a switch
  that trusts the whole folder. A folder path typed into "or type a path…" trusts the folder and
  indexes it in one step. The daemon canonicalizes the folder and refuses: at or above home (reusing
  `resolvesAtOrAboveHome`), the filesystem root, Mission Control's state directory and worktree
  pools, a path that is not a directory, and a path that is itself a repository root (that is an
  ordinary repository grant). A folder that only sits inside another repository's work tree, such
  as `~/code` under a dotfiles repository at home, is allowed.
- **Index.** Trusting a folder adds it to the indexed directories when it is not already indexed.
  A folder that cannot be indexed, because `MISSION_WORKSPACE_DIRS` sets the index and does not
  cover it or because the index is full, is refused and nothing is written. (Superseded: this
  bullet first said Trust would report the folder as trusted but not indexed when
  `MISSION_WORKSPACE_DIRS` manages the index. See "Later decisions" below.) The reverse never
  happens: indexing grants nothing.
- **Show.** Each trusted folder shows its path, its resolved path on hover, how many indexed
  repositories it covers, and the grants it gives. Covered cells are dashed folder pills, and
  repositories first seen since the operator last looked carry a **new** tag. In the matrix a
  trusted folder is one collapsible row, collapsed by default, with its covered repositories
  nested under it.
- **Change.** A folder's grant set is fixed (Foreman, Workflows, GitHub Inspector). There is no
  per-folder menu. To give one repository YOLO merges, click its YOLO cell.
- **Revoke.** From the folder row's remove button in the matrix, or by switching its group off in
  **Add repositories**: stop trusting the folder, after a confirmation that names every repository that
  loses trust and every one that keeps its own grants. Running sessions there stop getting live
  Foreman answers and Live repairs from their next prompt. An optional **Keep each as its own
  grant instead** converts the folder into per-repository entries first. There is no exclusion of
  one repository inside a trusted folder: to keep one out, move it out of the folder or stop
  trusting the folder.
- **Operator only.** The daemon route uses the dashboard's action token. A new protected settings
  key `trust.folders` (owner `trust-grants`) makes `mission_settings` refuse reads and writes of it,
  beside the allowlist keys it already refuses; sessions can find it but not use it.

### Defaults

- **New install:** default-on. On first start the daemon trusts every default indexed directory
  that exists at that moment: `~/workspace`, `~/code`, `~/dev` and `~/upstart`, **only those that
  exist**, silently: no card asks first. A folder that does not exist
  is never trusted in advance, so an agent cannot create `~/code` later and clone into a trusted
  folder that nobody chose.
- **Existing install:** decided, **offer once, do not apply.** One one-click offer to trust the
  default indexed directories that exist, naming how many repositories each covers. Upgrading
  trusts nothing by itself. The offer is C's Setup card, shown once in Settings > Setup. A fresh
  install records the offer as done when its database is created, so the card never appears there,
  even after its seeded folders are revoked.

### The risk, stated plainly

With trusted folders, **automation can act in anything that lands in `~/workspace`, `~/code`,
`~/dev` or `~/upstart`**, including a repository an agent has just cloned from elsewhere. The
chain that matters:

1. An agent clones `github.com/someone/else` into `~/code`.
2. The same agent, or another one, files a backlog task there with `create_task`.
3. Autopilot launches an agent in that repository with no operator in the loop. Foreman answers
   its prompts live, possibly steered by that repository's own instructions. If workflow Commands
   are on, its branch-authored scripts run with the daemon's filesystem authority, which is not a
   sandbox.
4. When that agent opens a pull request, **GitHub Inspector reviews it and posts the review
   comments under the operator's GitHub account**, in a repository the operator may never have
   looked at.

No merge happens without the operator, because a folder never grants YOLO merges.

**Guard rails**, all in scope:

1. **Never YOLO merges.** A folder grants Foreman, Workflows and GitHub Inspector, never YOLO
   merges.
2. **Operator only, and never from the index.** Adding a trusted folder needs the operator.
   `trust.folders` is protected, and indexing a directory, which agents can do, never trusts it.
3. **No broad folders.** Home or above, `/`, and any folder that is or contains Mission Control's
   state directory or worktree roots are refused when saved: by the folders route, by the
   per-repository trust route the Dispatch card uses, and by the four existing allowlist writers
   for newly added entries. An entry stores the resolved path, so a
   symlink re-pointed later cannot widen it, and the shared matcher stays unchanged.
4. **Seed only what exists.** Defaults never trust a folder that does not exist yet.
5. **Tag every arrival in Trust.** A repository first seen in a trusted folder carries a **new**
   tag in Trust. The ‡ Commands warning in Trust extends to folder rows.

What remains, stated plainly: an arrival is visible only to an operator who opens Trust, and
nothing can exclude it short of moving it or stopping trust in its folder. From the moment it
lands, Foreman answers there, Workflows act there, and GitHub Inspector posts reviews there
under the operator's GitHub account. Jordan accepted this with his base-set and notice answers.

### Naming

The UI calls it **Trusted folders**, a noun beside the matrix's **Trusted** pane. A row reads
"Every repository inside a trusted folder, at any depth, gets Foreman, Workflows and GitHub
Inspector." Its settings
key is `trust.folders`. It never uses "auto-trust", which belongs to **Trust repositories Claude
Code starts in** (`workflows.autoTrustRepos`). Both surfaces and both doc sections say which one
is which. The name is decided.

### Feature flag and settings contract

- Lands behind a preview flag `trusted-folders` in `src/shared/feature-flag-registry.ts`,
  following `docs/feature-flags.md`: preview, then default-on, then retirement, each its own pull
  request.
- The flag gates the Trust UI, the add and remove routes, the defaults, and the new-arrival tag.
  The matcher already honours a folder entry with the flag off. That is today's behaviour, and the
  flag does not change it.
- `trust.folders` is declared at its owner as a protected key (operator-only, refused to sessions
  for reads and writes) with search keywords, per CONTRIBUTING's setting onboarding contract.

### Fix the stale "Add repositories" list

A small, independent fix, decided as phase 1, with no flag since it is a defect:

- On mount, Trust sends a plain read and a `rescan` read, newest scan wins, as Dispatch does
  (`DispatchModal.tsx:2541-2542`).
- It re-reads with `rescan` when the window regains focus or the document becomes visible, the
  pattern `HarnessesPanel.tsx:579-591` uses, so a clone made in another terminal is listed when
  the operator comes back to the window.
- It subscribes to `onCachedReposDropped`, so an indexed-directory change made elsewhere is picked
  up.
- `docs/dispatch-and-backlog.md:573-574` is corrected to say what Trust shares with the picker.

## Mock-ups

Three options, each drawn in its empty, populated, newly-cloned-repository-appears and revoke
states, in the app's own styles:

- Option A, Trusted folders band at the top of Trust: `docs/mockups/folder-trust/a-trusted-folders-band.html`
- Option B, per-folder toggle inside Add repositories: `docs/mockups/folder-trust/b-folder-toggle-in-add.html`
- Option C, prompt at first run and at dispatch time: `docs/mockups/folder-trust/c-prompt-at-setup-and-dispatch.html`

The mock-ups are git-ignored and live only in the planning checkout, so they are named here as paths
rather than linked. Jordan chose **B + C**, described
in prose under "The Trust pane design" so no phase depends on an uncommitted file. The mock-ups
draw an earlier Foreman and Workflows base set; the decided set adds GitHub Inspector.

## Adopted decisions

Jordan's answers to review `53af0559-4dc1-4ba6-afb8-a69dd6be6358` (revision 1, 2026-12-11):

| Decision | Answer |
|---|---|
| Trust pane design | **B + C**, settled in the session on 2026-12-12 ("go with your recommendations"). See "The Trust pane design". |
| Grants a trusted folder gives | **Same as Add repositories: Foreman, Workflows, GitHub Inspector.** Never YOLO merges. |
| Existing installs | **Offer once, do not apply.** |
| Depth | **Nested at any depth.** |
| Default folders on a new install | **Every default indexed directory that exists:** `~/workspace`, `~/code`, `~/dev`, `~/upstart`. |
| Notice for a newly cloned repository | **Only a "new" tag in Trust.** No inbox notice, no Exclude, no matcher change. |
| Setting name | **Trusted folders**, settings key `trust.folders`. |
| Phase order | **Stale-list fix, daemon, Trust UI, new-arrival tag, defaults and default-on, retire the flag.** The Dispatch card, which B + C added, is its own phase placed after the Trust UI; it needs only the daemon phase, so it can be built alongside the Trust UI. |
| After the plan | **Create the phased implementation plan.** |

Revision 1 was approved as a bundle in the same answer. Every later revision, which applied these
answers, added the phase files and folded in review findings, was approved before it was
committed.

### Later decisions

| Decision | Answer |
|---|---|
| A trusted folder that cannot be indexed (index full, or `MISSION_WORKSPACE_DIRS` sets it and does not cover the folder) | **Refuse it; write nothing.** Jordan's answer to question `9016868b-209c-4135-98e9-58a8a463baf5` during phase 2's review (2026-12-13). It replaces "trusted but not indexed" here and "trust anyway and return `indexWarning`" in phase 2. A folder the environment's directories already cover is trusted as usual. The write result keeps `indexWarning`, always null. |

## The Trust pane design (B + C)

Jordan combined **B** (a per-folder switch in **Add repositories**) with **C** (a Setup card and a
Dispatch card). In the session he took the recommendation on each of the four questions that
combination raised:

1. **New installs are seeded silently.** Every default indexed directory that exists is trusted at
   first start with no card. C's Setup card is only the one-time offer for existing installs.
2. **The Dispatch card appears only when missing trust would block or hold the task**: the chosen
   after-work workflow uses Live delivery (today refused with **Grant it in Trust**), or the task
   goes to the backlog while autopilot is on and the repository is not trusted for Foreman. It
   replaces the **Grant it in Trust** link with in-place buttons: **Trust ~/code (N repositories)**
   when the repository sits in an indexed folder, and **Trust only this repository**, which writes
   the same per-repository grants **Add repositories** writes. The dispatch is never blocked by the
   card itself.
3. **A folder outside the index is trusted and indexed in one step** by typing its path into
   "or type a path…" in **Add repositories**.
4. **The matrix shows each trusted folder as one collapsible row**, collapsed by default, with its
   covered repositories nested under it and a remove button on the folder row. That row is the
   at-a-glance summary of what is trusted. The group switch in **Add repositories** does the same.

What each surface owns:

| Surface | Owns |
|---|---|
| **Add repositories** (Trust) | One group per indexed directory with a **Trust whole folder** switch; covered repositories listed as "trusted by folder"; a typed folder path trusts and indexes |
| **Trusted** matrix (Trust) | One collapsible folder row per trusted folder (count, dashed Foreman, Workflows and Inspector cells, "per repo" YOLO, remove button), nested covered repositories, **new** tags |
| **Setup** | The one-time existing-install offer card |
| **Dispatch** | The in-place trust card when missing trust would block or hold the task |

## Phases

[phased-plan.md](phased-plan.md) is the implementation index: sizing, dependency graph, merge
order and the cross-phase contracts. Each phase is one mergeable pull request with its own focused
tests and, for UI, its own Playwright spec under `e2e/specs/`:

1. **Fresh "Add repositories" list.** The stale-list fix. No flag.
2. **Daemon: trusted-folder entries.** The route family, validation, allowlist writes, indexing,
   protected `trust.folders` key and client helpers, behind the preview flag `trusted-folders`.
3. **Trust pane: folders.** B's grouped Add pane, typed folder path, collapsible folder rows and
   revoke.
4. **Dispatch trust card.** C's in-place card in the dispatch form.
5. **New-arrival tag.** First-seen tracking and the **new** tag.
6. **Defaults and default-on.** Silent seeding on new installs, the Setup offer card for existing
   installs, the flag moved to default-on, and the docs.
7. **Retire the flag**, after a release has shipped default-on, per `docs/feature-flags.md`.

## Verification

- Unit tests run one file at a time with the preload
  (`node --test --import ./test/setup-state.mjs --import tsx test/<file>.test.ts`). The full suites
  run in CI.
- Every UI phase adds a Playwright spec that drives the built dashboard, selects by role and label
  (no test ids), and spends no model tokens.
- `npm run typecheck`, `npm run lint` and `npm run konsistent` pass in every phase. No phase
  changes the shared matcher.
