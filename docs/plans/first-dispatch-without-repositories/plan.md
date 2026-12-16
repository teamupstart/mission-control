# First dispatch on a brand new install with no repositories

| | |
|---|---|
| Status | Revision 5. Planning only: nothing here is implemented. Every decision is settled: D1, D2 and D4 to D7 from Jordan's review of revision 1 (2026-12-12), D3 from his answer of 2026-12-15 ("yes to all four", relayed from his inbox card by the Agent Platform PM resident), and DP1 from his approval of revision 3 (section 9.3). The implementation phases are in [phased-plan.md](phased-plan.md). Revision 4 named the git-ignored mock-ups as paths instead of links, for the documentation link check in CI, and recorded DP1 as decided. Revision 5 applies GitHub Inspector's first review of the plan's pull request: G6's notice now holds on the one-action Clone and dispatch path, the new gh sign-in is behind the flag, and phases 3, 5, 7 and 8 list the tests they were missing. |
| Source | Danny Brown's thread in #mission-control, 2026-12-11 (https://upstart.slack.com/archives/C0BSM5KRR1Q/p1797003346557079), and his related thread (https://upstart.slack.com/archives/C0BSM5KRR1Q/p1796842972524459), both read as data. |
| Base | Investigated at `1ab0e2d12` (2026-12-12): sections 2 and 3 describe that build and cite its lines. Re-checked at `b24324575` (2026-12-15) for every fact the phases build on; where the two differ, this revision says so, and the phase files cite `b24324575`. Code wins where a doc disagrees. |
| Builds on | Pixel's plan **Trusted folders** (`docs/plans/trusted-folders/plan.md`, revision 3), now shipped on `main`: the plan (#2215) and phases 1 to 6 (#2232, #2236, #2249, #2241, #2284, #2324, with the fix #2273). The `trusted-folders` flag is `default-on`; only its retirement remains. Section 4 lists every dependency and difference. |
| Owns | The gap Pixel leaves out: picking a GitHub repository that is not on disk, cloning it, a slug or URL as the repository, and the first run with zero repositories. |

## 1. The answer in brief

A new user with no checkout under `~/workspace`, `~/code`, `~/dev` or `~/upstart` meets three walls, not one:

1. **Nothing to pick.** Every dispatch, chat included, needs a git main checkout on disk. Guided Dispatch (on by default) asks "Which repo is this for?" over an empty field with no list and no link. The plain form says "0 repos found - type to filter". A slug or URL is accepted by the field and refused by the server after **Dispatch now**: "not a git repository: teamupstart/mission-control".
2. **Nobody to ask.** The workaround Jordan described (ask an agent in an open session to clone and trust) needs a session, and there is none. The only session that runs without a repository is a resident (Dispatch > Resident > "No repository"), and nothing on an empty install points there.
3. **The default dispatch is refused in a fresh checkout.** After Danny's terminal clone the repository is listed, but the default `ship` dispatch (after-work No-Mistakes Review, Live delivery) is refused with 409 "This workflow uses Live delivery, which is not granted for this repository. Grant it in Trust", shown only after pressing **Dispatch now**. So Danny's first observation is wrong about the list and right about the outcome. Since this was recorded, Pixel's Dispatch trust card (#2241) fixes this wall in place, with **Trust ~/x (N repositories)** and **Trust only this repository**, but still only after submit, because the form cannot know a workflow's delivery mode before it (section 4).

**Decided (D1, D2).** Build one daemon clone service (clone by `owner/name` through the user's `gh`, into the clone folder the user chose, then index it and apply the trust the operator chose). Put it first behind a **first-run card** in Dispatch and Setup (option C) that clones by name or URL (option B's field). Then add a **GitHub list and search** to the normal Repo picker (option A), and `mctl clone` for headless mode and Linux servers (option E). Do not build the repository-less setup session (option D). Keep the GitHub CLI as the only GitHub client: no OAuth. Ship the **honest empty states** fix first; it needs nothing else. D6 put phases 1 to 5 before Pixel's plan; Pixel's plan has since shipped, so every phase builds on its code directly. The clone folder follows D3 (section 9.2).

**Two security findings** come out of the investigation and matter to both plans (section 3.7): a dispatched agent holds the token that `mctl trust` uses, so "operator-only trust" holds on the MCP surface but not against a session with a shell; and a dispatched Claude Code session loads the repository's own `.claude/settings.json`, so the first dispatch into a freshly cloned repository runs that repository's hooks. The first is now its own plan task (D7, section 9.1).

## 2. What a new user sees today

Recorded on 2026-12-12 on a throwaway `HOME` and `MISSION_HOME` (no checkouts, no sessions, fake agent binaries, a fake signed-in `gh`, discovery off, its own port), driving the built dashboard with Playwright. The screenshots are on the Today page, `docs/mockups/first-dispatch/00-today.html`.

| Step | What it shows | Points anywhere useful? |
|---|---|---|
| First open | Tour picker; "Set up this machine" is recommended: "choose which repositories your agents may use". Its stops cover Setup tools and Trust grants. | No step mentions a code folder or cloning. |
| Fleet | "No agent sessions detected. Start a Claude Code, Codex or Pi session in a terminal pane and it will appear here." | Points to a terminal, not to Dispatch. |
| Banner | "1 required setup check needs attention." (2 when `gh` is below 2.100.0 or not signed in). With `gh` fine, the one required gap is **At least one detected repository**. | **Open Setup** links `#/settings/setup` with no anchor (`SetupBanner.tsx:54`). Setup opens on the first family with a required gap, so it lands on Repositories only when Agent CLIs, Terminals and GitHub are clean; nothing is highlighted. |
| Setup > Repositories | "None of the 4 indexed directories holds a git repository. Add the directory that holds your checkouts, or clone one into an indexed directory, then press Rescan now." Rows `~/workspace`, `~/code`, `~/dev`, `~/upstart`, each "not found". "Open repository setup guide" is an external link. | The best copy in the product, and the only one that says "clone". It cannot clone. |
| Dispatch, Guided | "Which repo is this for?" over an empty field; the rest of the form dimmed; no list opens; no count. | No. |
| Dispatch, plain form (Danny's "Freeform") | "0 repos found - type to filter". Add to backlog, Clear and Dispatch now are disabled. The disabled Dispatch now's tooltip reads "Provision a worktree and launch the agent now (⌘/Ctrl+Enter)". | No link; the tooltip does not say a repository is missing. |
| A slug or URL | `teamupstart/mission-control` and `https://github.com/teamupstart/mission-control` both enable Dispatch now, then fail: 400 "not a git repository: ...". | No. |
| Kind `chat`, no repository | Dispatch now stays disabled. | No. |
| Settings > Trust | "No repositories found in your workspace. Type a path below to add one." The path field refuses anything that is not a checkout (`POST /api/repos/resolve` answers "not a git repository" for a slug, a URL and a plain folder). | No. |
| After cloning in a terminal | Dispatch lists the checkout on its next open. The default ship dispatch is refused: "This workflow uses Live delivery, which is not granted for this repository. Grant it in Trust". | Yes, but only after a failed submit. |
| Dispatch > Resident | Agent Shepherd and Sidekick, "Repository optional", "No repository": "A private working directory is created for this run and removed when it ends." | The one session that needs no repository. Nothing leads here. |

Limits of the run: the fake agent binary did not launch (its path is not resolvable the way the e2e wrapper makes it), so a chat dispatched into the fresh checkout was accepted (200), passed the prepare phase's trust checks, and then failed to start for a fixture reason. That is not a product finding. The model-catalog warning in the screenshots has the same cause.

## 3. What the code does

### 3.1 Discovery, indexing and trust

- **Discovery is a directory walk.** `scanRepos` walks the indexed directories at any depth (unless `MISSION_REPOS_MAX_DEPTH` limits it), records a directory holding `.git` or bare metadata and stops there, skips hidden folders other than `.bare`, and does not follow descendant symlinks (`src/server/repos.ts:366-427`). A new install indexes `~/workspace`, `~/code`, `~/dev`, `~/upstart` (`src/shared/repo-index.ts:5-10`). Those that do not exist are kept and reported "not found".
- **The list is cached.** A plain read answers from the last scan and refreshes behind it; `rescan` waits for a new walk (`repos.ts:441-508`). Dispatch reads both on every open (`DispatchModal.tsx:2541-2542`), which is why a terminal clone appears on the next open.
- **Indexing grants nothing.** Trust is four allowlists (Foreman, Workflows, GitHub Inspector, Shipping) behind one prefix matcher, `repoAllowlisted` (`src/shared/allowlist.ts`). Pixel's plan section "What the code does today" covers this in detail; this plan relies on it unchanged.
- **One automatic grant exists:** `workflows.autoTrustRepos` appends a repository to the Workflows allowlist when a Claude Code home session first registers there (`src/server/home-dispatch/trust.ts:29-55`). It never fires for a dispatched agent.

### 3.2 What Guided and Freeform dispatch list, and why

Both list **every indexed checkout**, trusted or not (`RepoCombobox` over `listRepos`); neither reads an allowlist. Guided is the same form with a pass over Repo, Kind, Harness and After work (`src/web/lib/guided-dispatch-steps.ts:18`); its Repo step is the form's own combobox, so it lists exactly what the plain form lists. With zero repositories the combobox renders no list at all, because it draws one only when there are matches (`RepoCombobox.tsx`), and the field hint is `${repos.length} repos found - type to filter` (`DispatchModal.tsx:2947-2951`). Every footer button requires `draft.repoRoot` (`DispatchModal.tsx:2786`, `:4010`, `:4067`).

What makes the outcome look trust-filtered: the default after-work for `ship` is No-Mistakes Review, which uses Live delivery, and `liveDeliveryLaunchBlock` refuses it when the repository is not in the Workflows allowlist (`src/shared/workflow.ts:3870-3888`). The form shows the refusal with a **Grant it in Trust** door (`src/web/lib/workflow-fix.ts:19-28`, `DispatchModal.tsx:3952-3972`), but only after a submit. That file's own comment says this is the grant "an operator meets on a fresh install, where the machine-wide switch already ships on and the allowlist ships empty".

### 3.3 What Freeform accepts as a repository source, and what owner/name or a URL would take

`POST /api/tasks` parses `DispatchSchema` (`repoRoot: z.string().min(1)`, `src/shared/protocol.ts:1554`) and calls `prepareTaskRepositories` with `shortNameSelectors: "none"` (`src/server/routes.ts:10523-10529`), which ends in `resolveTaskRepoRoot`: the path must be a git main checkout, or the answer is `not a git repository: <path>` (`repos.ts:775-807`). The MCP `create_task` path also allows a short name that matches one indexed checkout's folder name (`src/server/task-repository-preparation.ts:22-75`). No path anywhere accepts a remote.

Accepting `owner/name` or a URL needs four things, none of which exists:

1. A parser. `parseGitHubRemoteUrl` already reduces `https://`, `ssh://`, `git://` and `git@github.com:` forms to `{ owner, repo }`, github.com only (`src/shared/github-repository.mjs:24-43`). It needs a bare `owner/name` form and a refusal for everything else.
2. A resolver: `gh repo view owner/name --json ...` to prove the repository exists and the account can read it, and to read its size and default branch.
3. A clone, which the daemon has never done: no `git clone`, `gh repo clone` or `gh repo list` exists in `src/` (the only `git clone` string is copy text in `ConductorPanel.tsx:161`).
4. A decision about **when** the clone happens. The task row's invariant is "a main checkout on disk", enforced at every door. Cloning before the task row is created keeps that invariant; cloning as a dispatch phase would break it for every reader of `task.repoRoot`. This plan clones first.

### 3.4 How the GitHub CLI is used today

- **One seam.** Every daemon `gh` call resolves `ghBin()` (`src/server/config.ts:296-314`, override `MISSION_GH_BIN`) and runs through the generic `run()` (`src/server/util/exec.ts:202`), which buffers output (no streaming), takes a timeout and an optional `AbortSignal`, and never throws. No git or gh network caller passes a signal today, and none reports progress.
- **No OAuth and no direct API.** No `api.github.com` fetch, no GitHub App, no OAuth flow. The stated reason: "there is no token for this app to ask for, store, or leak" (`src/server/inspector/github.ts:22-26`).
- **Setup checks.** `gh-cli` (required; below `GH_MINIMUM_VERSION = "2.100.0"` it needs setup, `src/server/setup/index.ts:138,153-168`; remedy `brew install gh`) and `gh-auth` (required; `gh auth status --hostname github.com` must match "Logged in to github.com", `:243-262`; remedy is an external guide link, because `gh auth login` is not one of the sign-ins Setup can launch, `src/server/setup/install.ts:116-121`).
- **When gh is missing or signed out**, features degrade one by one: PR chips stay unknown, the Inspector cannot find its own login and resolves nothing, the issue source says "gh is not authenticated - run `gh auth login`", product reports refuse. Dispatch itself is not gated on gh.
- **Accounts and organizations.** Nothing parses the accounts in `gh auth status`; github.com is hard-coded (no `GH_HOST`, no GitHub Enterprise). SAML SSO refusals are classified once, `classifyGitHubSsoRefusal` (`src/shared/github-sso.mjs:31-41`), which returns the organization and gh's authorize link; #2189 made every call name its repository so gh never chooses one.

### 3.5 What trust a freshly cloned repository needs

| To do this in a fresh clone | Needs | Today on a new install |
|---|---|---|
| Dispatch `ship` with its default after-work (No-Mistakes Review, Live delivery), or any after-work that uses Live delivery | Workflows | Refused at submit (409, `workflow-repo-trust`) |
| Dispatch `chat`, `scout`, or any kind with After work None | nothing | Works |
| Backlog autopilot launches its tasks; Foreman answers live | Foreman | Skipped; drafts |
| Inspector posts reviews | GitHub Inspector | Drafts only |
| Workflow Commands run branch-authored code | Workflows, Commands on | Off |
| Merge by itself | Shipping (YOLO merges) | Never from this plan |

So the minimum for "my first default dispatch works" is the Workflows grant; the base set Pixel and Trust's **Add repositories** use is Foreman, Workflows and GitHub Inspector (`DEFAULT_ADD_GRANTS`, `src/web/lib/trust.ts`). This plan uses that base set and never YOLO merges.

### 3.6 Sessions without a repository

- **Tasks: never.** `TASK_KINDS` all need a repository except `resident` (`src/shared/task.ts:908-911`); chat cannot be backlogged (`task.ts:442-443`), so MCP `create_task`, which always files to the backlog, cannot make one.
- **Residents: yes.** A resident profile launches with `repoRoot: null` into `$MISSION_HOME/residents/runs/<id>/workspace`, removed when the run ends (`src/server/residents/manager.ts:762`, `residents/workspace.ts:7-10`). The built-in **Sidekick** is a full Claude Code resident with shell and all native MCP sources (`residents/builtin-residents.ts`), so it could clone into `~/code` today.
- **Copilot** is a system resident with no shell, file or web tools (`COPILOT_BUILTIN_TOOLS = []`, `src/shared/copilot.ts:33-38`). It cannot clone. Its flag was off by default at `1ab0e2d12` and is on by default since #2285.
- **Settings over MCP are off on a new install.** `mission_settings` works only after the operator ticks "Allow sessions to access Mission Control settings" in Trust, which is off by default (`src/server/session-settings.ts:25`) and can be turned on only from the desktop app (`:89-91`). So on a fresh install, and on any standalone daemon including Linux, an agent cannot even add an indexed directory. Jordan's own install has it on, which is why his test prompt worked.
- **Home sessions** (headless mode) register with a null repository when started outside a checkout, and their dispatch refuses "the task needs a repo" (`src/server/home-dispatch/drafts.ts:161,360`).

### 3.7 Two security findings

1. **Trust is operator-only on the MCP surface, not against a shell.** `mission_settings` refuses every allowlist key (`src/server/session-settings-protected.ts:38-49`), and Pixel's plan says so correctly. But `POST /api/workflows/trust` (what `mctl trust` calls) checks only the harness token (`routes.ts:3095-3096`), and every agent launch receives that token through a loopback token file (`src/server/agent-subprocess-env.ts:266-275`). `src/cli/trust.ts` states it: "a shell that can read the operator's token can change trust". So any dispatched agent can grant Workflows trust, and switch on Live delivery, for any repository. This is very likely how Jordan's test prompt "add it to trust like everything else" succeeded. It undermines Pixel's guard rail "operator only, never from the index" and any rule here that "an agent's clone never gets trust". Decision D7. Re-checked at `b24324575`, the gap is wider: every `/api` route is gated only by `requireLoopback`, a check of the `Host` header (`src/server/routes.ts:2121-2125`), and `sessionControlCallerRefusal` (`src/server/session-control.ts:149`) treats a request as the operator whenever it carries no agent headers. So a local process that omits them passes as the operator on every dashboard write, including Pixel's shipped `POST /api/trust/folders` and `POST /api/trust/repositories`. The security task filed for D7 was told.
2. **A fresh clone configures its first agent.** Dispatched Claude Code sessions load `settingSources: ["user", "project", "local"]` (`src/server/harness/claude/sdk.ts:1971`), so a cloned repository's `.claude/settings.json` hooks run shell commands on this machine on the first dispatch, and its `AGENTS.md` and `CLAUDE.md` steer the agent, whatever Mission Control's trust says. Cloning makes it easy to land a repository nobody has read. Guard rail G6.

## 4. Pixel's plan: what this builds on, depends on, and where it differs

Pixel's plan has shipped (revision 3; the merges are listed in the header), so this plan depends on shipped code, not on a plan in flight.

| Point | Pixel (shipped) | This plan |
|---|---|---|
| Trusting a folder | `trustFolder` (`src/server/trust/folders.ts:158`) writes the Foreman, Workflows and Inspector lists (`TRUSTED_FOLDER_GRANTS`) and indexes an uncovered folder; never YOLO merges. | The first-run card's "Trust every repository in this folder" box calls it. With `trusted-folders` switched off, the box reads "Trust this repository" instead. |
| One repository's grants | `trustRepository` (`:366`) behind `POST /api/trust/repositories`. | The clone flow's per-repository trust calls it. No second writer of the allowlists. |
| New-install defaults | Every default indexed directory **that exists at first start** is trusted, silently (#2324); a folder that appears later never is. | Consistent, and covers the gap: on Danny's machine none existed, so nothing was trusted. The card is where the clone folder is chosen, and it is trusted only by the operator's click. |
| "Index never grants trust" | A rule, because agents can edit the index. | Kept: cloning indexes the folder; only the operator's box grants. |
| Operator only | The folder routes are "the dashboard's". | Section 3.7.1: `/api` needs only a loopback `Host`, so "operator only" is a header convention until the security task (D7) lands; both plans depend on it. |
| Dispatch trust card | `DispatchTrustCard` (#2241) replaces **Grant it in Trust** with **Trust ~/x (N repositories)** and **Trust only this repository**, on the refusal path, because `WorkflowSummary` carries no delivery mode (`src/shared/workflow.ts:4237`). | Owned by Pixel. Revision 1's pre-submit Live-delivery item is dropped. This plan's card and clone row sit in the same form as separate components. |
| Stale lists and naming | `useIndexedRepos` refreshes on focus (#2232); the name is **Trusted folders**, never "auto-trust". | The clone service also invalidates the repository cache when a clone lands; this plan's setting is `repoClone.directory`, never "trusted". |

Nothing here changes `workflows.autoTrustRepos`, the shared matcher, or any of Pixel's shipped behaviour.

## 5. Options

Each option is drawn in five states (empty, loading, populated, error, success) in the app's own styles. Open them side by side:

- Today, as recorded: `docs/mockups/first-dispatch/00-today.html`
- Option A, GitHub picker in Dispatch: `docs/mockups/first-dispatch/a-github-picker-in-dispatch.html`
- Option B, slug or URL, clone on dispatch: `docs/mockups/first-dispatch/b-slug-or-url-clone-on-dispatch.html`
- Option C, first-run card in Dispatch and Setup: `docs/mockups/first-dispatch/c-first-run-card.html`
- Option D, setup session without a repository: `docs/mockups/first-dispatch/d-setup-session-without-repo.html`
- Option E, terminal first, mctl clone: `docs/mockups/first-dispatch/e-terminal-mctl-clone.html`

The mock-ups are git-ignored (so they are named as paths, not linked), predate DP1 (option E's prompt now grants Workflows only), and draw `~/code` as the clone folder for illustration only; the default is D3's (section 9.2). The chosen design will be restated in prose in the phase documents, so no phase depends on an uncommitted file.

### Option A: pick a GitHub repository inside Dispatch

The Repo list gains an **On GitHub** group under **On this machine**, fed by one `gh api graphql` call for the viewer's repositories (owned, collaborator, organization member; most recently pushed first), cached for a few minutes, plus search as the user types. A remote row says where it will clone. Picking one adds a clone row under the field (size, visibility, destination, trust box) and the primary button becomes **Clone and dispatch**: the clone runs in the form with progress, and the dispatch goes out when it lands (after the agent-config notice when the repository carries agent configuration, G6). A row whose origin matches a checkout already on disk picks that checkout instead.

- **First run:** open Dispatch, pick `teamupstart/mission-control`, Clone and dispatch, done. No Setup, no Trust.
- **Trust:** the box in the clone row (D4). Asked for more only when a later choice needs it (YOLO merges; Commands), through today's Trust doors.
- **Cost:** large. Clone service plus a listing route (GraphQL, cache, SSO and rate-limit handling, about 300 lines), a grouped combobox, the clone row and its states (about 800 web lines), Playwright specs with a fake `gh` that lists and clones from a fixture bare repository.
- **For:** meets Danny's expectation exactly, and helps every user, not only the first run. **Against:** the biggest UI change to the most-used form; the GitHub group must never slow the local list.

### Option B: type `owner/name` or a GitHub URL, clone on dispatch

No new list. The Repo field learns that `owner/name`, `github.com/owner/name`, `https://github.com/...` and `git@github.com:...` name a GitHub repository. When the text parses as one and is not on disk, a row resolves it through `gh repo view` and offers **Clone and dispatch**, exactly as in A.

- **First run:** the hint says "paste a GitHub URL or type owner/name"; paste, Clone and dispatch.
- **Trust:** the same box as A.
- **Cost:** medium. The clone service plus a parser, a resolve row and its states (about 350 web lines).
- **For:** small, fixes Danny's second observation directly, and the same field serves A and C later. **Against:** the user must know the exact name; no discovery; on its own the empty state still looks like a dead end.

### Option C: a first-run card in Dispatch and Setup

Only while the index holds **no repository**, Dispatch's Repo step (Guided and plain) is one card: **Clone from GitHub** (B's field) or **My checkouts are elsewhere** (add a folder to the index), with a required **Clone into** folder selection (D3) and **Trust every repository in this folder (Trusted folders)**. The same card is the remedy of Setup's required **At least one detected repository** row, which the banner deep-links to and highlights (the `?anchor=setup/repositories-add` deep link exists; the banner never used it). The fleet's empty state gains **Dispatch your first agent**. Once a repository exists, the normal picker returns and the card never shows again.

- **First run:** banner or Dispatch shows the card; clone `teamupstart/web-app` (or add `~/src`); the card hands back to the Repo step with it chosen.
- **Trust:** one decision for the folder, using Pixel's model, so later clones there need no question. Before Pixel lands, per-repository grants.
- **Cost:** medium. The clone service plus the card in two places and the banner anchor (about 600 web lines).
- **For:** fixes the exact situation Danny hit, in the places he looked, and is the natural partner of Pixel's trusted folders; invisible to existing users. **Against:** helps only the first run; a user who later wants another remote repository still needs A or B.

### Option D: a repository-less setup session

From the empty Dispatch and fleet, **Set up with an agent** opens Dispatch > Resident with a new built-in **Setup** profile and "No repository". The agent asks what to clone through the attention inbox, clones with its own `gh` into `~/code` (indexed by default, so no settings write is needed), and files the first task. It cannot grant trust; it asks, and the operator grants from a new inbox action.

- **First run:** launch Setup, answer two inbox questions, grant trust, watch it file the first task.
- **Trust:** an inbox card per batch; the button is the operator's.
- **Cost:** medium (profile, two entry points, an operator-only inbox grant action), plus D7 is a prerequisite, or the agent can grant trust itself.
- **For:** reuses the resident machinery; flexible (several repositories, odd layouts). **Against:** needs a working, signed-in agent CLI and spends tokens before anything works; non-deterministic; cannot add a folder outside the defaults on a fresh install, nor at all on Linux (session settings need the desktop app); the most security-sensitive path (an agent choosing what to clone and asking for trust).

### Option E: terminal first, `mctl clone`

`mctl clone owner/name [--into <folder>] [--trust]` calls the same clone service, prints progress, and on a TTY asks whether to trust the clone, granting Workflows through the call `mctl trust` makes (DP1, section 9.3). `mctl setup` gains a repositories step that offers to clone. The headless "the task needs a repo" refusal names `mctl clone`. The dashboard's empty states can show the command to copy.

- **First run (headless or SSH):** `mctl clone teamupstart/web-app`, answer y, start `claude` there or dispatch.
- **Trust:** the TTY prompt; scripted use needs `--trust` explicitly, which grants through the call `mctl trust` makes (DP1, section 9.3).
- **Cost:** small (about 300 lines), once the service exists.
- **For:** the only option that serves headless mode and Linux servers natively. **Against:** alone, it still sends a dashboard user out to a terminal, as Danny was.

### Comparison

| | A picker | B slug or URL | C first-run card | D setup session | E mctl clone |
|---|---|---|---|---|---|
| Removes wall 1 (nothing to pick) | yes | yes, if the name is known | yes | yes | in a terminal |
| Removes wall 3 (untrusted default dispatch) | trust box | trust box | folder trust | inbox grant | TTY prompt |
| Discovery of remote repositories | list and search | none | none (A adds it later) | the agent lists | none |
| Helps after the first run | yes | yes | no | no | yes |
| Headless and Linux | Linux browser only | Linux browser only | Linux browser only | weak (no settings on Linux) | native |
| Spends model tokens | no | no | no | yes | no |
| Deterministic | yes | yes | yes | no | yes |
| Cost (non-test lines, beyond the shared service) | about 1,100 | about 350 | about 600 | about 500 plus D7 | about 300 |

```mermaid
flowchart LR
  subgraph Today
    U1[New user] --> D1[Dispatch: 0 repos]
    D1 -->|slug or URL| X1[400 not a git repository]
    U1 -->|leaves the app| T1[Terminal: git clone into ~/code]
    T1 --> D2[Dispatch lists it]
    D2 -->|default ship| X2[409 Live delivery not granted]
    X2 --> TR[Settings > Trust]
  end
  subgraph Recommended
    U2[New user] --> C2[First-run card in Dispatch or Setup]
    C2 -->|owner/name, then GitHub list| S2[Clone service in the daemon]
    S2 --> I2[Indexed through the clone folder]
    S2 -->|operator's box| G2[Trusted folder or own grant]
    I2 --> R2[Repo step, checkout chosen]
    G2 --> R2
    R2 --> L2[First session launches]
  end
```

## 6. Behaviour every option must define

### 6.1 The GitHub CLI's states

| State | A, B, C (dashboard) | D | E |
|---|---|---|---|
| Not installed | The GitHub group or the clone field says "Install the GitHub CLI" and links Setup > GitHub; local folders still work. | The agent cannot clone with gh; it may try `git clone` with whatever credentials git has. | "gh is not installed" and the Setup remedy. |
| Below 2.100.0 | Same as today's Setup row; cloning refuses with its message. | Same. | Same. |
| Not signed in | "Not signed in to github.com" with **Sign in with gh**, which opens `gh auth login --web` in a visible terminal (a new `SETUP_SIGN_IN_COMMANDS` entry; Setup's `gh-auth` row gains the same button). | The setup session fails its first clone and says why. | "Run: gh auth login --web". |
| Signed in to the wrong account | The list shows that account's repositories, and the header names it ("signed in as dbrown"). A repository it cannot read resolves as "Not found, or dbrown cannot read it. Switch account with `gh auth switch`." | Same message in a report. | Same text. |
| Organization with SAML SSO, token not authorized | Rows from that organization are missing or the resolve fails; the error reuses `classifyGitHubSsoRefusal` and shows gh's authorize link, then **Retry**. | Same, in the inbox. | Same, printed. |
| Private repository | Works whenever `gh repo view` works; marked **private**. `gh repo clone` uses gh's own credential, so no git credential helper is needed. | Same. | Same. |
| GitHub Enterprise host | Not supported, as today (github.com is hard-coded); a non-github.com URL is refused before any network call. | Same. | Same. |

### 6.2 Clone location, name collisions and an already-present checkout

- **Where.** A new setting `repoClone.directory` holds the clone folder, created on the first clone if it does not exist. D3 (section 9.2): the user configures it, and Settings can change it (a **Clone folder** row in Setup > Repositories, found by settings search). Until it is saved, Mission Control suggests the folder that directly holds the most checkouts (ties go to the shallower folder), or, when nothing is indexed, the first default indexed directory that exists, otherwise `~/code`. The suggestion is saved the first time the user confirms it: the first-run card makes that a required selection, and the picker and `mctl clone` then show the saved folder with a change control. One folder serves every owner. The folder is added to the indexed directories if not already indexed, unless `MISSION_WORKSPACE_DIRS` manages the index, in which case the clone is refused with that reason (a clone the index cannot see would be invisible). The same refusals as the index: not at or above home, not the filesystem root, not inside `MISSION_HOME`.
- **Already present.** Before cloning, the service compares the requested `owner/name` with the GitHub origin of every indexed checkout (`checkoutGitHubRepository`, `src/server/github/repository.ts:37`). A match answers `already on disk at <path>` with **Use it**, and nothing is cloned.
- **Destination taken by the same repository** (not indexed yet): use it, and index its folder.
- **Destination taken by another repository or a non-empty folder:** refuse, and offer `<directory>/<owner>-<name>` (D3) or a chosen folder. Never overwrite and never merge into an existing directory.
- **Two clones of one repository at once:** the second request joins the first job.

### 6.3 Large repositories, cancelled and failed clones

- **Before:** `gh repo view --json diskUsage` gives the size; above 1 GB the row says "Large repository: you can close this form; the clone keeps going."
- **During:** the clone is a daemon job with a visible state (queued, resolving, cloning with a percentage from `git clone --progress`, finishing, done, failed, cancelled), shown in the form or card and in a **Clones** list in Setup > Repositories, and pushed to every window by one content-free event. `run()` buffers output, so the service needs a streaming spawn for stderr progress through the same executable locator. Full history by default: a blobless clone would make later worktree checkouts and agent history reads hit the network.
- **Where it clones:** into a hidden sibling, `<directory>/.<name>.mission-clone-<id>`, which the scanner never enters (it skips hidden folders), then a rename on success. So a half-written checkout is never listed, never indexed and never dispatched (`fetchOrigin` already refuses a repository with no refs, `src/server/git/remote-default.ts:162-190`, for this reason).
- **Cancel:** an `AbortSignal` stops gh and git and removes the hidden folder. **Fail:** the hidden folder is removed, the job keeps the reason (network, SSO, not found, disk full, timeout), and **Retry** starts a new job. **Daemon restart mid-clone:** jobs are in memory; at start the service removes stale `.mission-clone-` folders in the clone directory and the job reads "interrupted by a restart" if a window asks.
- **Timeout:** generous and size-based, not the 4-second `run()` default.

### 6.4 Headless mode and Linux: where the prompts appear

| Surface | Clone prompt | Trust prompt |
|---|---|---|
| Dashboard on macOS (desktop app or browser) | The clone row (A, B) or card (C); Setup > Repositories | The box in the same row or card |
| Dashboard on Linux (browser served by the daemon) | Same; the folder is typed, there is no native folder picker | Same |
| Headless mode (Claude Code with the v2 mod) | `mctl clone` (E); the "needs a repo" refusal names it | `mctl clone`'s TTY prompt; `--trust` when scripted |
| A Claude Code session already running in a checkout | Not needed | Existing `workflows.autoTrustRepos` on registration |
| Option D | The setup session's inbox questions | An inbox card with an operator-only action |

No change to the v2 mod is needed (its files are Ife's); the headless surface is `mctl` and one daemon refusal string. Linux needs a `gh` install remedy other than `brew install gh`, which Setup lacks today; that is a Setup fix outside this plan.

### 6.5 Security: cloning arbitrary URLs and trusting what was just cloned

Risks:

- A URL can name any host, a local path, the `file` or `ext` protocol, or embed credentials.
- A repository can carry submodules pointing anywhere, and git has had clone-time vulnerabilities through submodules and symlinks.
- A fresh clone's `.claude/settings.json` hooks run on the first dispatch (section 3.7.2); its instructions steer the agent.
- Trusting it means automation acts there unattended: autopilot launches, Foreman answers live, workflows deliver, the Inspector posts under the operator's GitHub account.
- Agents can already grant Workflows trust with the token they hold (section 3.7.1).

Guard rails, recommended for every option that clones:

- **G1. GitHub only, by name.** Every input reduces to `owner/name` on github.com through the shared parser; anything else is refused before any network call, and a URL with credentials is refused and never logged. No user-supplied URL ever reaches git.
- **G2. Resolved by gh first.** `gh repo view` proves the repository exists and the signed-in account can read it, and supplies owner, visibility, fork parent, archived state, size and permission, all shown before the clone.
- **G3. Trust on the clone route is the operator's.** A request that carries agent credentials (the harness token, the scout credential, the agent actor header), judged by the rule session control uses (`sessionControlCallerRefusal`, `src/server/session-control.ts:149`), may clone only with `trust: "none"` (DP1). Agents can still clone with their own tools, and Mission Control grants those clones nothing.
- **G4. A safe clone.** `gh repo clone owner/name <hidden folder> -- --progress` with `protocol.file.allow=never` set for the clone, no submodules, `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`, a size-based timeout, the hidden-folder rename, and cleanup on cancel or failure.
- **G5. Trust only by the operator's explicit choice, never YOLO merges.** The box is ticked by default only when the owner is the signed-in user or one of their organizations (D4); a repository from any other owner shows `You are not a member of <owner>` and starts unticked.
- **G6. Say what the repository configures before the first dispatch.** The clone's success state lists `.claude/settings.json` (and whether it defines hooks), `.mcp.json`, `AGENTS.md`, `CLAUDE.md` and `.codex/` when present, with their paths (a fresh clone has no session, so the Files viewer is not available). A notice, not a gate. When **Clone and dispatch** finds any of them, it stops at the done row with the notice and dispatches on one more click, instead of dispatching the moment the clone lands; with none, it dispatches at once.
- **G7. The index never grants.** Cloning indexes the folder; only the operator's box grants (Pixel's rule, kept).
- **G8. Close the agent-trust path** (D7), without which G3 and G5 hold only against well-behaved agents.

### 6.6 Existing installs that already have repositories

- **A and B** appear for everyone once the flag is on; the local group comes first and its behaviour does not change; the GitHub group loads after it and never delays it.
- **C** never shows while any repository is indexed (D5). An install whose last repository is deleted sees it again, which is correct.
- **D's** entry points are only in the empty states.
- **E** is available to everyone.
- No existing allowlist entry, indexed directory or setting changes on upgrade.

## 7. The shared clone service

A, B, C and E (and, if chosen, D's operator grant) all use one daemon module, `src/server/repo-clone/`, so there is one source of truth for how a repository arrives:

```mermaid
flowchart LR
  UI[Dashboard: clone row or card] -->|POST /api/repos/clone, operator request| SVC[Clone service]
  CLI[mctl clone] -->|same route, trust none| SVC
  SVC -->|parse owner/name, refuse others| P[Shared parser]
  SVC -->|gh repo view| GH[(GitHub via gh)]
  SVC -->|already on disk?| IDX[Indexed checkouts and their origins]
  SVC -->|gh repo clone into hidden folder| FS[clone folder/.name.mission-clone-id]
  FS -->|rename on success| REPO[clone folder/name]
  SVC -->|add folder if missing, invalidate cache| IDX
  SVC -->|only if the operator ticked trust| AL[(Foreman, Workflows, Inspector allowlists or Pixel trusted folder)]
  SVC -->|repo_clone_changed| UI
```

It owns six routes behind the `repository-clone` flag (config read and save, resolve, start or join, list, cancel), one content-free event (`repo_clone_changed`), the protected setting `repoClone.directory` (empty until confirmed, with D3's suggestion beside it), and trust on success through Pixel's shipped `trustRepository` and `trustFolder`. **Caller rule** (D7 and DP1, section 9.3): a request `sessionControlCallerRefusal` identifies as an agent or a CLI may clone only with `trust: "none"` and may not change the setting; until the security task's credential lands, this separates Mission Control's own agent and CLI clients from the dashboard, not a determined process (section 3.7.1). [phase-2-clone-service.md](phase-2-clone-service.md) is the implementation guide, and `phased-plan.md` lists the cross-phase contracts.

### 7.1 Option A at scale

Jordan's concern (D1 note): listing, slowness and pagination across many repositories. The design never indexes, mirrors or pages through GitHub; it asks `gh` on demand for small, capped answers:

- **On open:** one GraphQL call for the viewer's 30 most recently pushed repositories (affiliations owner, collaborator and organization member), plus the viewer's login and organization logins. Cached in daemon memory for about 10 minutes per gh account and refreshed behind the answer, the stale-while-refresh pattern `listRepos` already uses.
- **On typing:** a scoped GitHub search (the viewer's login and organizations, name match), only after 2 or more characters and a 300 ms pause, at most 20 results. The browser aborts a stale request; the daemon joins identical in-flight queries and caches each query for a few minutes.
- **The local group never waits.** It renders from the existing repository cache at once; the GitHub group renders under it with its own timeout, and a failure there is one error row in that group, never an empty picker.
- **Rate limits:** the GraphQL answer reports the remaining budget; when it runs low, search pauses with `GitHub search paused until <time>` instead of failing on every keystroke.
- **Already on disk, cheaply:** a GitHub result is compared only with local checkouts whose folder name matches, and only their origins are read; no pass over every indexed repository.
- **Large organizations:** searched by name, never listed in full; the group shows at most 8 rows and "keep typing to narrow" beyond that. No "load everything" control.
- **Pinned by tests in phase 5:** at most one GitHub call per picker open, debounced and aborted searches, the local group drawn before any GitHub answer, and the paused state.

## 8. Decided combination and phases

Decided (D1, D2, D6): **C with B's field first, A's list next, E for headless; not D; GitHub CLI only.** Eight phases, each one pull request: 1 honest empty states (no flag: defects), 2 the clone service, 3 the first-run card, 4 clone from the Repo field, 5 the GitHub group in the picker, 6 `mctl clone`, 7 default-on and docs, 8 retire the flag (written, not scheduled until a release at default-on). [phased-plan.md](phased-plan.md) holds the table, the dependency graph, the merge order, the cross-phase contracts and the sizing, and links each phase file. Revision 2's single picker phase became phases 4 and 5: option B's clone row is what option A's list feeds into, and together with the listing route and its scale tests they would be one oversized pull request; D6's order is unchanged. The agent-trust fix (D7) is its own plan task, **Operator-only trust writes: agents must not grant trust with the harness token**; the clone route applies the caller rule from its first pull request (section 7).

## 9. Decisions

### 9.1 Adopted decisions

Jordan's answers to review `2b2accfa-8c2b-4379-9476-1eb18fccea9e` (revision 1, 2026-12-12):

| Id | Decision | Answer |
|---|---|---|
| D1 | Which option or combination | **C with B's field first, then A's list in the picker, then E for headless; not D.** His note: how will A cope with indexing, slowness and pagination across many repositories? Answered in section 7.1. |
| D2 | GitHub client | **GitHub CLI only**, with one-click gh sign-in from Setup and the card. No OAuth. |
| D3 | Where clones go | **Settled 2026-12-15: yes to all four proposals** (section 9.2). |
| D4 | Fresh clone trust | **An inline box at clone time, ticked for the user's own account and organizations, unticked for other owners**; a Pixel trusted folder covers it automatically. Never YOLO merges. |
| D5 | First-run flow for existing users | **Only while no repository is indexed.** |
| D6 | Phase order | **Empty states, clone service, card, picker, mctl clone, default-on, retire; phases 1 to 5 before Pixel.** The folder box switches on with Pixel's flag. |
| D7 | The agent-trust path | **A separate security task now; this plan's clone route is operator-only from day one.** Filed: **Operator-only trust writes: agents must not grant trust with the harness token** (plan task, high priority, backlog). |
| Follow-up | After the plan | **Create the phased implementation plan.** Done: [phased-plan.md](phased-plan.md) and eight phase files. |

The same answer approved revision 1 as a bundle. Revision 3 applied every answer, added the phase files and DP1, and Jordan approved it on review `aca028fd-5123-4a81-9bd0-58d5d9e376fb` (2026-12-15), choosing DP1's recommended option. Revision 4 only changed how the mock-ups are referenced and recorded DP1 as decided. Revision 5 applies GitHub Inspector's first review of PR #2372: G6 on the Clone and dispatch path, the flag gate on gh sign-in, and the tests phases 3, 5, 7 and 8 were missing. Each revision after an approval needs approval again.

### 9.2 D3, the clone folder (settled)

Jordan's rule (2026-12-12): clones go where the user configures; the setting defaults to the indexed location with the most repositories; it can be changed in Settings; and it is a required selection on the first-run card. His answer to the four follow-up questions (2026-12-15, relayed from his inbox card by the Agent Platform PM resident): **yes to all four**, as proposed:

1. **When nothing is indexed,** the first-run card preselects the first default indexed directory that exists, otherwise `~/code` (created on the first clone).
2. **"The indexed location with the most repositories"** is the folder that directly holds the most checkouts (`~/workspace/upstart` rather than `~/workspace`), ties to the shallower folder.
3. **Saved on first confirmation,** then shown with a change control in the picker and in `mctl clone`.
4. **Layout** `<folder>/<name>`, with `<owner>-<name>` on a name collision, and one folder for every owner.

### 9.3 DP1: how `mctl clone` authenticates (decided 2026-12-15: CLI callers clone without trust)

D7 makes the clone route operator-only, and D1 includes `mctl clone`. `mctl` sends the harness token on every call (`src/cli/daemon-call.ts:64`), which is exactly what the operator rule refuses, so `mctl clone` cannot reach an operator-only route until the security task gives the operator's CLI a credential agents do not hold. Jordan chose the recommended option on review `aca028fd-5123-4a81-9bd0-58d5d9e376fb`, and the phases implement it. The two alternatives are kept below as the record of what was weighed.

- **Chosen (recommended): CLI callers clone without trust.** A request identified as an agent or a CLI may clone with `trust: "none"` only. `mctl clone --trust` and its terminal prompt grant through the same call `mctl trust` makes today, so the security task fixes both together. Headless users get `mctl clone` now; Mission Control's clone never grants trust to an agent-identified caller. The same rule stops the CLI saving the clone folder, so a headless first clone uses the suggestion or `--into` and the setting stays unsaved until the dashboard confirms it.
- **Wait for the operator credential.** The route stays operator-only for every caller; phase 6 is written but not scheduled until the security task's credential lands.
- **`mctl clone` calls like the dashboard.** It omits its token, which passes the header-only operator check today (section 3.7.1); any agent running `mctl clone` would then get trust. Not recommended.

**The cost of OAuth, stated plainly** (D2, recorded as the reason for the answer). It needs a registered GitHub OAuth App or GitHub App, a new external resource with an owner, that organizations restricting third-party apps must each approve, with per-organization SAML SSO authorization on top. It adds a second GitHub identity beside gh's while every pull request, review, merge and push stays on gh, and cloning a private repository still needs gh's credentials or a new token path into git. Token storage and refresh need new work on Linux, and the shaper sign-in machinery carries over only its egress limits, store, callback page and Keychain binding, because GitHub supports neither MCP-style discovery nor dynamic client registration. Estimate: 1,500 to 2,500 non-test lines and a security review, for one benefit (listing without gh installed) when gh is already a required Setup check. And `gh auth login --web` already is GitHub's OAuth device flow, through the GitHub CLI's own app; one click makes it "sign in with GitHub" with none of the above.

## 10. Out of scope

- Implementing anything; this is a plan.
- Pixel's trusted folders, its stale-list fix and its defaults (Pixel owns them).
- The agent-trust fix itself: its own plan task (D7).
- The disabled **Run in a terminal** button in Setup (Danny's other thread): it is a Setup install remedy, not part of the first dispatch; noted for the backlog, with the reason in `SetupPanel.tsx:185,232`.
- GitHub Enterprise hosts, GitLab and other forges.
- A Linux `gh` install remedy in Setup.
- Changes to the v2 mod.
- Posting to Slack or replying to Danny.

## 11. Verification

- Each phase adds focused `test/` coverage, run one file at a time with the preload (`node --test --import ./test/setup-state.mjs --import tsx test/<file>.test.ts`): the parser and refusals, the resolver and clone service against a fake `gh` and fixture bare repositories (`tempDir` from `test/temp-root.mjs`), cancel and failure cleanup, the restart sweep, the operator-only refusal of agent credentials, and the setting's contract.
- Every UI phase adds a Playwright spec in `e2e/specs/` that drives the built dashboard against the fixture daemon with a fake `gh` (`MISSION_GH_BIN`), selects by role and label (no test ids), spends no model tokens, and calls `expectContentClearsBorder` for any new modal content. Phase 1's spec starts from an empty index and asserts each empty-state sentence and link.
- `npm run typecheck`, `npm run lint` and `npm run konsistent` pass in every phase; `npm run build` and `npm run smoke` where runtime surfaces change. Full suites run in CI.

## 12. Risks

| Risk | Mitigation |
|---|---|
| A clone takes minutes and the user thinks it hung | Determinate progress from git, the job survives closing the form, and Setup lists it. |
| The GitHub list is slow or rate-limited (search allows about 30 requests a minute) | The local group never waits for it; listing is one cached GraphQL call; search is debounced and degrades to the cached list. |
| A user clones a repository they did not mean to trust | G5 defaults by ownership, G6 shows what it configures, and Trust revokes. |
| An agent grants itself trust anyway | D7. Until it lands, the plan's guard rails are honest about the gap rather than claiming it closed. |
| Disk fills during a large clone | Failure removes the hidden folder; the reason names disk space. |
| Git LFS repositories | Clones follow the user's own git and LFS configuration; the plan does not change it. |
| This plan's phases 1, 3, 4 and 5 all edit the dispatch form, beside Pixel's shipped `DispatchTrustCard` | They are serial in the graph (1, then 3, 4 and 5), each adds its own component, and each phase file names the files it owns. |
| The "before Pixel" order in D6 no longer applies | Pixel shipped first; the phases call its shipped writers, and no phase carries a fallback writer. |
