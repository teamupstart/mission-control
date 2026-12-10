# Session-scoped skills: stop installing Mission Control skills globally

## Status

Revision 1 approved on 2026-12-10. Revision 3 corrects the live-session required-skill gate (section 6) to accept a skill delivered by either the bundle or a global link. Revision 4 specifies how cleanup lifts the duplicate rule before removing links (retiring folders, sections 1 and 7). Revision 5 makes per-session delivery independent of the global switch (section 3), and gates the default-on phase on an operator answer. The operator then chose a phased implementation plan; the implementation units are in [`phased-plan.md`](phased-plan.md), which consolidates the logical steps below into five merge units. The operator settled the behaviour in three rounds of questions before drafting; every answer is recorded under [Decisions](#decisions).

## Problem

`src/server/skills/reconcile.ts` symlinks every enabled catalog skill as `mission-<id>` into each harness's user-level skills folder:

| Harness | Folder written today | Gate |
|---|---|---|
| Claude Code | `~/.claude/skills` | always |
| Codex | `~/.agents/skills` | always |
| Pi | `~/.pi/agent/skills` | always |
| Gemini CLI | `~/.gemini/skills` | only while the `gemini-integration` preview flag is on |

Every session of those harnesses on the machine loads them, including sessions Mission Control never started. All seven skills (`grill`, `html-plans`, `html-report`, `mockups`, `phased-plan`, `pull-request`, `retro`) are `enforcement: triggered`, and several descriptions are broad (html-report, mockups, retro, grill), so a hand-started session in an unrelated project fires them. The shared folder makes it worse: Codex's `~/.agents/skills` is also read by Pi and by Gemini, so one Codex link reaches three harnesses.

## Outcome

- A session Mission Control launches (interactive, dispatched, ensemble member, resident run, scout, retro, home-dispatch) gets the enabled skill set at launch, through a mechanism scoped to that one session.
- A session Mission Control did not launch gets no Mission Control skills, even inside a Mission Control-managed worktree.
- Nothing is written into a checkout or worktree.
- An optional **"Also install for sessions Mission Control didn't start"** switch, off by default, restores today's global behaviour for people who want it.
- There is never a window in which a Mission Control session loses a skill it had.

## This reverses a documented decision

Global scope was chosen on purpose and restated twice:

| Where | What it says |
|---|---|
| `0eb235aae` feat(skills): fleet-wide skill toggles with live reload (2026-07-16) | "Toggling a skill on symlinks it into ~/.claude/skills ... so it reaches every session on the machine." |
| `docs/plans/custom-skills/plan.md`, Decisions table | "Scope: Global, v1. Removes the hook layer entirely from v1"; "Blast radius: Global is the point"; "Delivery: ... Native loading, covers hand-started sessions". Rationale: per-repo scoping was the only reason to add a `SessionStart` `additionalContext` hook layer, so global scope kept `harness-hook.mjs` write-nothing. |
| `a5ec3d530`, `1c7717572` (Codex), `c68cc0601` (Pi, #191), `a6de6adf5` (Gemini, #2058) | Extended the same global install to `~/.agents/skills`, `~/.pi/agent/skills`, `~/.gemini/skills`. |
| `5fd0921ca`, `6252e5c56` (#384) | Scoped the reconciler to the daemon's home and stopped the test suite uninstalling live skills. These guards exist because global writes are dangerous. |
| `docs/plans/default-on-optional-skills/plan.md`, product rule 6 | "The skills catalog remains machine-wide. Default-on reaches native harness sessions the app did not launch." |
| `docs/skills-and-settings.md`, "Skills (every session, mixed reload behavior)" | "applies to every session on this machine ... including sessions this app never launched", and "The blast radius is the point, and it's global." |

This plan supersedes the scope rows of the custom-skills plan and product rule 6 of the default-on plan. The implementing phases update both documents' status lines to point here.

**What the operator gives up by reversing it:**

1. A `claude`, `codex`, `pi` or `gemini` session started by hand, anywhere, no longer has `/mission-html-plans`, `/mission-retro` and the rest. That includes a session opened by hand in a Mission Control worktree (decided: no). The opt-in switch brings it back for everyone or no one.
2. Mission Control now carries launch-time plumbing per harness and runtime (a launch argument, an SDK option, an app-server call, or a home overlay) where it had one reconciler. Each harness upgrade can break its mechanism, so each gets a probe test.
3. A toggle no longer reaches every process through one folder; running sessions are updated through their own folders, and an ACP Gemini session only at its next launch (as today).
4. Per-session skill copies cost a few hundred kilobytes per live session on disk.

What it keeps: the master switch, per-skill toggles, default-on policy, reload loop, required-skill gates, and the `mission-` prefix discipline all stay.

## Decisions

Recorded from the operator's answers (rounds 1 to 3, 2026-12-10).

| # | Question | Answer |
|---|---|---|
| D1 | Should a session the operator starts by hand inside a Mission Control worktree get the skills? | **No.** Only sessions Mission Control launches get them; nothing is written into checkouts. |
| D2 | Offer an optional switch that restores global install? | **Yes, off by default.** |
| D3 | Shape of that switch | **One switch for all harnesses**, in the Settings, Skills panel. |
| D4 | Also narrow the broad skill descriptions (option 2)? | **No.** Session scoping alone. |
| D5 | Toggling a skill while sessions run | **Update the session's private skill folder and reload where the harness supports it; otherwise apply at next launch.** |
| D6 | Which Mission Control sessions get skills | **All of them, the same enabled set:** interactive, dispatched, ensembles, residents and scouts. |
| D7 | Removing existing global `mission-*` links | **Automatically at daemon start, per harness, once that harness's per-session delivery has shipped.** |
| D8 | Notice when links are removed | **An attention-inbox item the first time links are removed.** |
| D9 | A harness or runtime with no per-session mechanism | **Keep global links for that harness only until a mechanism exists, and say so on the Skills screen.** |
| D10 | Rollout | **Preview flag, then default-on, then flag retired.** |
| D11 | Claude mechanism | **`--add-dir` (SDK: `additionalDirectories`) on a private Mission Control folder holding `.claude/skills/mission-<id>`.** Names and `/reload-skills` unchanged. |
| D12 | Codex terminal sessions | **Build a per-session `CODEX_HOME` overlay for terminal sessions, as its own phase.** |
| D13 | After the plan is finalized | **Create phased implementation plan.** |

Design rule adopted without a question (stated in round 2): when the global switch is on, a Mission Control session skips per-session delivery for any skill already linked in a folder that harness reads, so no skill loads twice.

## Per-harness mechanism

Verified means read in source, help output or bundled code, or shown by a harmless local test that sent no prompt. Inferred means derived from adjacent evidence and owed a probe in its phase. The worktree has no `node_modules`; SDK facts were read from the main checkout, which is a few versions behind the lockfile (claude-agent-sdk 0.3.330 vs 0.3.337, pi-coding-agent 1.6.0 vs 1.8.0, codex-sdk 0.171 vs 0.174). Each phase re-checks its SDK at the pinned version.

| Harness / runtime | Mechanism | Status | Skill name | Live reload | Where it goes |
|---|---|---|---|---|---|
| Claude Code terminal (2.1.339) | `--add-dir <bundle>/claude`, the folder holding `.claude/skills/mission-<id>` | Verified: binary help says an `--add-dir` directory "also loads its skills and commands"; loader logs list them as additional skills | Unchanged, `/mission-<id>` | `/reload-skills` re-reading add-dir skill folders is **inferred**; the Claude merge unit (Phase 1 in `phased-plan.md`) probes it on a real terminal (a local slash command, no model call) | `leadingArgs` in `src/server/dispatcher.ts:1068`; resume in `src/server/harness/resume.ts:154`; precedent `multiRepoDispatch.launchArgs` in `src/shared/harness-capabilities.ts:843` |
| Claude Agent SDK | `additionalDirectories` (the SDK's `--add-dir`) | Verified in `sdk.d.ts`; Mission Control already passes it for extra worktrees at `src/server/harness/claude/sdk.ts:1854` | Unchanged | The existing reload loop already sends the reload command to SDK sessions as a turn (`src/server/skills/reload.ts:274`) | `src/server/harness/claude/sdk.ts:1854`; relaunch spreads the base options at `:1895` |
| Codex app-server (0.172.0) | JSON-RPC `skills/extraRoots/set { extraRoots: [<bundle>/codex] }` after `initialize`, before `thread/start` or `thread/resume` | **Verified by local test**: `skills/list` gained the skill and a `skills/changed` notice fired; it adds to existing roots | Frontmatter `name` | App-server skills watcher emits `skills/changed` (verified); watching an extra root is inferred, probed in the Codex merge unit (Phase 3 in `phased-plan.md`) | `src/server/harness/codex/sdk.ts:1643` to `:1761`; one app-server per session (`sdk-deps.ts:225`) |
| Codex terminal | Per-session `CODEX_HOME` overlay whose `skills/` holds links to the operator's `~/.codex/skills` entries (including `.system`) plus the session's copies | No flag or config key adds a root (verified from binary strings; `skills.config` only enables or disables known skills). Overlay adding skills is **inferred** from the resident overlay, which links `~/.codex` entry by entry (`src/server/harness/codex/resident-home.ts:309`) | Frontmatter `name` | Codex watches `$CODEX_HOME/skills` (inferred) | `prepareCodexLaunch` `src/server/harness/codex/launch.ts:72` gains an env channel; rollout path mapping (`operatorRolloutPath`) and session discovery must read through the overlay |
| Pi terminal (0.85.1) | `--skill <bundle>/pi` (repeatable; a directory loads every skill in it) | Verified: help and `dist/core/skills.js:372-396` | Frontmatter `name` | `/reload` re-runs the loader including extra paths (verified `resource-loader.js:263-335`) | `preparePiLaunch` `src/server/harness/pi/launch.ts:22`; argv at `dispatcher.ts:1202`, `:1213`; `resume.ts` |
| Pi SDK | `resourceLoaderOptions.additionalSkillPaths` | Verified `resource-loader.d.ts:82` | Frontmatter `name` | Loader reload re-merges the paths (verified); whether Mission Control can trigger it on an SDK session is inferred, else next launch | `src/server/harness/pi/sdk-deps.ts:465` |
| Gemini terminal (0.72.1) | Launch-private `GEMINI_CLI_HOME` overlay with a real `.gemini/skills` folder: links to the operator's own entries plus the session's copies | Verified in bundled code: `homedir()` returns `GEMINI_CLI_HOME`, user skill roots are `<home>/.gemini/skills` and `<home>/.agents/skills` | Sanitized frontmatter `name` | `/skills reload` re-runs discovery against the overlay (inferred mapping, verified function) | `geminiTerminalMissionLaunch` `src/server/harness/gemini/launch.ts:41`; builder `home-overlay.ts:133` (today links both roots back at `:175-176`) |
| Gemini ACP | Same overlay | Verified as above | Same | None: ACP has no `/skills` command; next launch (as today) | `src/server/harness/gemini/sdk.ts:1300-1313` |

**No harness is left without a mechanism.** The D9 fallback (keep global links for that harness) is therefore only a safety valve: a harness whose `sessionSkills` capability is null keeps global delivery automatically, and the Skills screen says so.

**Launch paths.** Every agent session goes through `Dispatcher.dispatch` (`src/server/dispatcher.ts`): fresh terminal (`:1068`), SDK (`dispatchEmbedded` `:2351`, then `supervisor.start`, then `spec.launch` `src/server/sdk/supervisor.ts:599`), SDK restore (`supervisor.ts:1803`), terminal resume and handoff (`harness/resume.ts:140-170`, from `/api/sessions/:id/launch` and `managed-episode-resume.ts:53`), residents (the `residentLaunch` hook, `dispatcher.ts:419`, composed in `residents/launch.ts:124`), ensemble members (`ensembles/member-launch.ts:54`), scouts (`dispatcher.ts:939`), retro (`retro.ts:414`), home-dispatch (`home-dispatch/drafts.ts:382`), and the pipeline engineer SDK host (`dispatcher.ts:2081`). So each harness needs one fresh-launch seam and one resume seam, and D6 (same set for every kind) falls out of putting delivery there.

## Design

### Flow, before and after

```mermaid
flowchart LR
  subgraph Before
    R1[reconcile.ts at daemon start and on toggle] --> G1[~/.claude/skills, ~/.agents/skills, ~/.pi/agent/skills, ~/.gemini/skills]
    G1 --> A1[Every session on the machine]
  end
  subgraph After
    L[Dispatcher launch or resume] --> M[Session skill bundle: state dir / session-skills / session id]
    M -->|--add-dir, extraRoots, --skill, CODEX_HOME or GEMINI_CLI_HOME overlay| S[This one session]
    T[Skills toggle] --> M
    T --> RL[Reload loop: /reload-skills, /reload, /skills reload]
    R2[reconcile.ts] -->|only when global switch on, flag off, or harness has no mechanism| G2[Global folders]
  end
```

### 1. The session skill bundle (new owner: `src/server/skills/session-bundle.ts`)

- One folder per session under the daemon's state home: `<state>/session-skills/<session id>/`, with one subfolder per harness layout (`claude/.claude/skills/`, `codex/`, `pi/`, `gemini/`). Under a `MISSION_HOME` override it lives in that home, so the test isolation rule of `skillsDirFor` holds by construction.
- Each enabled skill is **copied** (decided in D11's option text) from the catalog as `mission-<id>/`, so an edit inside the bundle cannot reach the catalog, and the session's `--add-dir` access covers only copies.
- A small manifest records the config generation and the skill ids the bundle holds. The required-skill gate and the reload loop read it.
- Writes are atomic per skill (write to a temp sibling, then rename), the same publish-by-rename rule the native addons use, so a session reading mid-update never sees half a skill.
- Lifecycle: materialized before launch and before resume; updated in place on a toggle; deleted when the registry emits `session_remove` (a listener, never a second eviction path); and swept at daemon start for bundles whose session no longer exists.
- **Duplicate rule:** a skill is left out of the bundle when a `mission-` or `fleet-` link for it already exists in a folder that harness reads (its own global folder, plus `~/.agents/skills` for Pi and Gemini). This is what makes every delivery phase safe to activate while global links still exist, and it is the round-2 rule for the global switch. A folder the reconciler has marked as **retiring** does not count: the bundle owner keeps a retiring-folder set, empty until cleanup, and the rule ignores links in those folders, so a bundle can take a skill over before its link is removed (section 7).

### 2. Capability slot

Add `sessionSkills: SessionSkillsSpec | null` to `HarnessCapabilities` in `src/shared/harness-capabilities.ts`, beside `skills`. It names, per runtime, how a bundle reaches a session (`launch-args`, `sdk-option`, `app-server-roots`, `home-overlay`) and whether a toggle reloads (reusing `skills.reloadCommand` and `reloadRuntimes`). Launchers read the slot, never branch on the agent name (Oxlint `repository/agent-comparison`). A harness declares it only when every runtime it has is covered, so the predicate below is per harness.

### 3. One delivery predicate

In `src/server/skills/` (shared by reconcile, launch, gate and Settings):

- `sessionDelivery(agent)` is true when the `session-scoped-skills` flag is on and `sessionSkills` is declared for that agent. It does **not** read the global switch: Mission Control sessions keep their bundles whether or not the switch is on.
- `globalDelivery(agent)`, for harnesses with a `skills` capability, is true when the flag is off, or the global switch is on, or no `sessionSkills` is declared (D9). Only this predicate reads the switch.

Both can hold at once: with the switch on, a harness gets global links **and** its sessions keep their bundles, and the duplicate rule leaves out of each bundle any skill a global link already delivers, so nothing loads twice. Turning the switch off goes through the cleanup in section 7, which puts those skills back into live bundles before removing the links.

`reconcileSkillLinks` writes a harness's global folder only when `globalDelivery` holds for every harness whose folder it is, and otherwise removes only links it owns (the existing `mission-`/`fleet-` prefix, symlink-only, catalog-target discipline). Shared-folder rule: `~/.agents/skills` belongs to Codex, but Pi and Gemini read it, so once cleanup (step P8, merge unit Phase 4) exists it is written only when Codex's `globalDelivery` holds.

### 4. Settings

- `SkillsConfig` (`src/shared/protocol.ts:3092`) gains `globalInstall: boolean`, default false, declared through the setting onboarding contract (stable searchable key, read/write behaviour, access policy at the owner, `mission_settings` find/get/set coverage).
- The master switch keeps its meaning: off means no Mission Control session gets skills and no global links exist. Per-skill toggles keep theirs, now scoped to Mission Control sessions (plus everyone when `globalInstall` is on).
- The Skills panel (D3) shows the switch with copy along the lines of "Also install for sessions Mission Control didn't start. Writes ~/.claude/skills, ~/.agents/skills, ~/.pi/agent/skills and ~/.gemini/skills." The panel heading copy changes from "every session on this machine" to "sessions Mission Control starts". Each harness row states its delivery: "Loaded per session" or "Installed globally: no per-session mechanism yet" (D9). The Skills category keeps its `Writes ~/` badge only while the switch is on.
- All of it shows only while the preview flag is on; with the flag off the panel is unchanged.

### 5. Reload on toggle (D5)

`applySkillsConfig` updates every live bundle, then the reload loop (`src/server/skills/reload.ts`) proceeds as today with one change: `reloadTargets` reads each session's bundle manifest generation rather than the global generation alone. SDK sessions keep the existing path, which sends the reload command as a turn (`src/server/skills/reload.ts:274`). Codex (both runtimes) relies on its watcher. Gemini ACP and any runtime without a reload apply at the next launch, and the panel's pending count says so.

### 6. Required-skill gates

`skillInvocationForAgent` and `requiredSkillCommand` (`src/server/skills/invoke.ts:58`, `:107`) consult `installProblem`, which checks global links today. Under `sessionDelivery` the launch-time question becomes "can the catalog materialize this skill" and the live-session question becomes "does this session receive it from either source". That means the bundle manifest holds it at a generation the session has reloaded, or the duplicate rule left it out because one of our global links for it exists in a folder that harness reads. Checking the manifest alone would reject globally delivered skills during the preview rollout. Plan, Pull Request and Retro gates keep failing closed when neither source provides the skill.

### 7. Global link cleanup and notice (D7, D8)

Cleanup is the reconciler's existing removal path under the new predicate, run at daemon start and whenever the flag or switch changes. Before removing a folder's links it marks that folder retiring in the bundle owner, so the duplicate rule ignores links there. It then re-materializes every live bundle for the harnesses that read the folder and owes those sessions a reload, removes the links, and finally clears the mark. A session launched while the mark is set also gets the copies, and a running session never drops a skill. The first time any link is removed, Mission Control raises one attention-inbox item naming the folders and links removed and how to restore them (the global switch). A stored marker (`app_config`) keeps it to once.

## Phases

These are the logical steps. [`phased-plan.md`](phased-plan.md) groups them into five merge units (1+2, 3+4, 5+6, 7+8, 9) and defers step 10 until after a soak. Order and dependencies:

```mermaid
flowchart TD
  P1[P1 Bundle, flag, predicate, capability slot] --> P2[P2 Claude terminal + SDK]
  P1 --> P3[P3 Pi terminal + SDK]
  P1 --> P4[P4 Gemini terminal + ACP]
  P1 --> P5[P5 Codex app-server]
  P5 --> P6[P6 Codex terminal CODEX_HOME overlay]
  P1 --> P7[P7 Settings: global switch, panel copy, harness status]
  P2 --> P8[P8 Global link cleanup + inbox notice]
  P3 --> P8
  P4 --> P8
  P6 --> P8
  P7 --> P8
  P8 --> P9[P9 Docs reversal + flag default-on]
  P9 --> P10[P10 Retire the flag]
```

| Phase | Scope | Depends on | Rollback | Check before merge | Effort |
|---|---|---|---|---|---|
| **P1 Foundation** | `session-scoped-skills` preview flag in `src/shared/feature-flag-registry.ts`; `session-bundle.ts` (materialize, update, manifest, duplicate rule, eviction listener, startup sweep); `SessionSkillsSpec` slot, null for every harness; `sessionDelivery`/`globalDelivery` predicates (reconcile unchanged because no harness declares the slot). | none | Revert; nothing reads the slot yet. | Unit tests for bundle copy, atomic update, manifest, duplicate rule, sweep; flag registry tests; `npm run typecheck`, `lint`, `konsistent`. | M, 1.5 days |
| **P2 Claude** | Declare `sessionSkills` for Claude; `--add-dir` in terminal launch and resume; `additionalDirectories` in SDK launch and relaunch (add the field to `sdk-types.ts`); resident Claude runs; manifest-aware reload targets; per-session required-skill gate. | P1 | Flag off restores global-only behaviour; revert is clean. | Probe on a real `claude` terminal that `/reload-skills` re-reads an add-dir skill folder (local command, no prompt); fake-claude e2e asserts `--add-dir` and bundle contents; unit tests for gate and reload targets. | L, 2.5 days |
| **P3 Pi** | Declare `sessionSkills` for Pi; `--skill <bundle>/pi` in terminal launch and resume; `additionalSkillPaths` in SDK; `/reload` on toggle. | P1 | Flag off; revert. | fake-pi and fake-pi-sdk record argv and options; re-check `additionalSkillPaths` at pinned pi-coding-agent 1.8.0. | S, 1 day |
| **P4 Gemini** | Declare `sessionSkills` for Gemini; build the overlay on every launch that delivers skills (terminal and ACP), making `.gemini/skills` a real folder of operator links plus bundle copies, leaving MCP and standing-instruction handling unchanged; `/skills reload` on terminal. | P1 | Flag off; revert. | Overlay unit tests (operator's own skills still listed, real `~/.gemini/skills` untouched); fake-gemini e2e; `gemini skills list` under a throwaway overlay. | M, 1.5 days |
| **P5 Codex app-server** | `skills/extraRoots/set` per session after `initialize`; resident runs add the bundle to their existing overlay. Codex does not declare `sessionSkills` yet (terminal not covered), so this ships inert behind the capability, exercised by tests. | P1 | Revert; inert in product. | fake-codex answers the method (it already answers unknown methods with an empty result); unit test that the call precedes `thread/start` and `thread/resume`; probe that the watcher sees bundle updates. | S, 1 day |
| **P6 Codex terminal** | Per-session `CODEX_HOME` overlay for terminal launch and resume (generalize `prepareResidentCodexHome`: link every operator entry, real `skills/` with operator entries plus bundle copies, untouched `config.toml`); rollout-path mapping and session discovery through the overlay; declare `sessionSkills` for Codex. | P5 | Flag off; revert. Overlay is per session and disposable. | Discovery, resume, transcript and auth work through the overlay (unit plus fake-codex e2e); operator `~/.codex` unchanged; overlay removed with the bundle. | XL, 3.5 days |
| **P7 Settings** | `globalInstall` setting through the onboarding contract; Skills panel switch, copy and per-harness delivery status; `globalDelivery` honours the switch (`sessionDelivery` does not read it). | P1 | Flag off hides it; revert. | Playwright spec on the panel (switch, copy, status rows, `expectContentClearsBorder` if a modal is added); `mission_settings` find/get/set test. | M, 1.5 days |
| **P8 Cleanup** | Reconciler follows the predicates: stops writing and removes owned links in each folder whose harness now has session delivery; re-materializes live bundles and owes reloads first; one-time attention-inbox item. | P2, P3, P4, P6, P7 | Turn the global switch on (restores links on next reconcile) or flag off; revert. | Unit tests that only owned symlinks go and hand-written skills (directories, foreign symlinks, other prefixes) survive; test that a live session's bundle gains the skill before the link goes; e2e for the inbox item on fake agents with an isolated home. | M, 1.5 days |
| **P9 Docs and default-on** | Rewrite "Skills" in `docs/skills-and-settings.md`, the capability rows in `docs/harnesses-and-terminals.md`, `docs/configuration.md`, README mentions; status notes on the custom-skills and default-on plans; flag to `default-on`. | P8 | Flag back to preview. | `scripts/check-doc-links.mjs`; skills-default e2e copy; release note text. | S, 0.5 day |
| **P10 Retire the flag** | After a soak with no regressions, remove the flag and the flag-off branch; global delivery remains only behind the switch and D9. | P9 plus soak | Revert. | Retirement steps in `docs/feature-flags.md`. | S, 0.5 day |

Docs travel with each phase for the surface it touches; P9 writes the reversal narrative once.

**No window without skills.** Until P8, global links stay exactly as today, and the duplicate rule leaves any globally linked skill out of the bundle, so a Mission Control session always has every enabled skill from one source or the other. P8 adds the bundle copy before it removes the link.

## Test plan

- **Unit (`test/`, `node:test`)**: bundle materialize, copy isolation, atomic update, manifest, duplicate rule, eviction cleanup and startup sweep; predicates across flag, switch and capability; reconcile cleanup removes only `mission-`/`fleet-` symlinks into the catalog; required-skill gate under both deliveries; reload targets read bundle generations; Codex overlay entry linking and rollout mapping; Gemini overlay keeps operator skills; setting onboarding coverage. Existing `skills-reconcile`, `skills-multi-harness`, `skills-reload`, `skills-dir-home`, `skills-required-invoke`, `residents-skills` keep passing with the flag off.
- **E2E (`e2e/specs/`, fake agents, no model tokens)**: fake-claude, fake-codex, fake-pi, fake-pi-sdk and fake-gemini learn to record the skill delivery they received (argv, env, app-server call). Specs: launching each harness with the flag on delivers the bundle and writes nothing to the isolated global folders; toggling a skill updates the bundle and owes a reload; the global switch restores links; the cleanup inbox item appears once; the Skills panel copy and status rows. `skills-default.spec.ts` copy updates.
- **Probes (manual, no prompts)**: Claude `/reload-skills` with an add-dir folder; Codex watcher on extra roots and overlay `skills/`; Gemini `/skills reload` under an overlay. Record results in each phase's PR.

## Risks

| Risk | Mitigation |
|---|---|
| `/reload-skills` may not re-read add-dir folders (inferred). | Probe first in P2; if it fails, Claude terminal toggles apply at next launch and the panel says so (D5 allows this). |
| `--add-dir` grants file access to the bundle folder. | The folder holds only copies; nothing it contains is read back. |
| Codex terminal overlay breaks discovery, resume or auth. | P6 is isolated, per session and behind the flag; resident overlay code is the starting point; fake-codex e2e covers resume. |
| A harness upgrade changes a mechanism. | One probe test per mechanism against the pinned version, and the capability comment records the verified version. |
| Running sessions lose a skill during cleanup. | P8 re-materializes and owes reloads before unlinking. |
| Pi and Gemini already see Codex's `~/.agents/skills` links (duplicates today). | The duplicate rule counts that folder for them; P8 removes it last, after Codex has session delivery. |
| Bundles leak on crash. | Startup sweep removes bundles with no live session. |

## Open questions

1. Is there an existing daemon-originated attention-inbox path for a one-time notice, or does P8 add one? P8 investigates (`src/server/attention-*.ts`, `src/server/report.ts`) and follows the existing owner.
2. Does the Pi SDK expose a reload Mission Control can call on a live SDK session? If not, Pi SDK sessions apply toggles at next launch.
3. Should the per-session bundle also carry operator-registered resident skill sources? Out of scope here; residents get the same enabled catalog set (D6).

## Effort

About 15 working days across ten phases. Critical path: P1, P5, P6, P8, P9 (about 8 days); P2, P3, P4 and P7 run in parallel with P5 and P6.
