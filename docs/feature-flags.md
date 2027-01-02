# Feature flags

The flag core stores one set of operator choices for this machine. The registry includes
[Bug Fix Inspector](residents.md#built-in-residents),
**Headless mode** (`headless-mode`), [Task shaping](task-shaping.md),
[Shaper sign-in](task-shaping.md#a-shaper-that-signs-in) (`shaper-sign-in`),
[Guidance matching](task-shaping.md#guidance-matching) (`guidance-matching`),
[Voice form fill](voice.md#voice-form-fill-preview) (`voice-form-fill`),
[Voice wake word](voice.md#wake-word-preview) (`voice-wake-word`),
[Push-to-talk conversations](voice.md#push-to-talk-conversations-preview) (`voice-conversation`),
[Independent voice surface placement](voice.md#independent-voice-surface-placement-preview) (`voice-surface-placement`, opt-in),
[Outcome ledger](outcome-ledger.md) (`outcome-ledger`),
[Workflow attention](workflows.md#workflow-attention-preview) (`workflow-inbox-cards`),
[Herdr Desktop](harnesses-and-terminals.md#herdr-desktop) (`herdr-desktop`, opt-in),
[Remote Control](sessions.md#remote-control) (`remote-control`),
[Cost dashboard](sessions.md#cost-dashboard-preview) (`cost-dashboard`),
[System alerts](attention-and-alerts.md#system-alerts-preview) (`system-notifications`),
[Worktree evidence cleanup](#worktree-evidence-cleanup) (`worktree-evidence-cleanup`),
[Scout reader layout](archives.md#giving-the-report-more-room-preview) (`scout-reader-layout`),
[Workflows in the top bar](workflows.md#how-much-is-running) (`top-bar-workflows`),
[Workflows V2](workflows-v2.md) (`workflows-v2`, opt-in) and
[Plugins](plugins.md) (`plugins`, opt-in) as previews.
[Editable intent](#editable-intent-on-upgrade) (`editable-intent`),
[Relayed Goal amendments](sessions.md#confirming-a-relayed-goal-amendment) (`relayed-goal-amendments`),
[Session-scoped skills](skills-and-settings.md#session-scoped-skills) (`session-scoped-skills`),
[Achievements](achievements.md) (`achievements`), [Copilot](copilot.md) (`copilot`),
[Trusted folders](configuration.md#trusted-folders) (`trusted-folders`),
[Guided tours in Setup](#guided-tours-in-setup) (`setup-tours`),
[Managed session completion](#managed-session-completion) (`managed-session-completion`),
[Leftover checkouts](worktrees-and-checks.md#leftover-checkouts) (`leftover-checkouts`),
[Automatic worktree cleanup](worktrees-and-checks.md#automatic-worktree-cleanup) (`automatic-worktree-cleanup`),
[Storage usage ledger](storage.md#saved-usage-and-walk-history) (`storage-ledger`),
[Gemini via Antigravity CLI](configuration.md) (`gemini-integration`),
[Display settings hub](ui.md#layout-console-or-board-in-settings) (`display-settings-hub`),
[Pull request writing instructions](skills-and-settings.md#edit-the-pull-request-skill) (`pull-request-writing`),
[Resident names on cards](residents.md#finding-a-resident) (`resident-card-names`),
[Resident model fallback](residents.md#model-fallback) (`resident-model-fallback`),
[Resident loop settings](residents.md#resident-loop-settings) (`resident-loop-settings`),
[Resident standing instructions](skills-and-settings.md#standing-instructions) (`resident-standing-instructions`),
[Clone repositories from GitHub](configuration.md#clone-repositories-from-github) (`repository-clone`),
[Copy button on code blocks](ui.md#copy-button-on-code-blocks) (`code-block-copy`),
[Simpler Worktrees settings](worktrees-and-checks.md#simpler-worktrees-settings) (`worktrees-split-view`),
[Inbox settings hub](attention-and-alerts.md#focused-inbox) (`inbox-settings-hub`),
[Report briefs](#report-briefs) (`report-briefs`),
[Reply briefs](#reply-briefs) (`reply-briefs`),
[Work streams](#work-streams) (`work-streams`),
[Task source sync review](dispatch-and-backlog.md#keeping-imported-backlog-tasks-updated) (`task-source-sync-review`),
[GitHub task kind mapping editor](dispatch-and-backlog.md#task-kind-from-a-github-label) (`github-kind-mapping-editor`),
[Close source item when deleting backlog tasks](dispatch-and-backlog.md#close-a-source-item-when-deleting-a-backlog-task) (`backlog-delete-close-source`),
[Workflow authoring through MCP](workflows.md#workflow-authoring-through-mcp) (`workflow-mcp-authoring`) and
[Workflow history retention](workflows.md#retention-history-exports-and-workflow-health) are on by default.
The voice flags [Voice addressing](voice.md) (`voice`),
[Voice first-preview hold](voice.md#first-preview-hold-preview) (`voice-first-preview-hold`),
[Voice prefix recovery](voice.md#prefix-recovery-preview) (`voice-prefix-recovery`),
[Voice card fill without a name](voice.md#card-fill-without-a-name-preview) (`voice-card-fill`),
[Voice custom words](voice.md#custom-words-preview) (`voice-custom-words`),
[Spoken inbox announcements](voice.md#spoken-inbox-announcements-preview) (`voice-spoken-replies`),
[Voice replies in the inbox](voice.md#replies-in-the-inbox-preview) (`voice-inbox-replies`),
[Speaker overlay](voice.md#speaker-overlay-preview) (`voice-speaker-overlay`) and
[Spoken answer length](voice.md#spoken-answer-length-preview) (`voice-answer-length`) are on by default.
See [Voice is on by default](#voice-is-on-by-default) for what that does and does not start.
The inbox flags [Inbox in the title bar](attention-and-alerts.md#inbox-in-the-title-bar) (`inbox-title-bar`),
[Inbox file previews](attention-and-alerts.md) (`inbox-file-previews`),
[Did not start in the inbox](attention-and-alerts.md#did-not-start) (`inbox-launch-failures`) and
**Direct decision answers** (`inbox-direct-answers`) are on by default.
So are [Focused Inbox](attention-and-alerts.md#focused-inbox) (`focused-inbox`) and
[Scout reports in Inbox](archives.md#send-a-scout-to-inbox) (`inbox-scout-reports`). See
[Focused Inbox and Scout reports on by default](#focused-inbox-and-scout-reports-on-by-default).
The workflow flags [Live review for ensemble winners](ensembles.md#the-workflow-handoff) (`ensemble-live-review`),
[Workflow decision recording](workflows.md#operator-decision-cutoff) (`workflow-decision-recording`),
[Workflow recovery from sessions](workflows.md#recovery-from-a-session) (`workflow-session-recovery`),
**Workflow Persona model fallback** (`workflow-persona-model-fallback`),
[Persona repository access](#persona-repository-access) (`persona-repository-access`) and
[Inspector review recovery](inspector-and-shipping.md#recover-an-exhausted-review-allowance) (`inspector-review-recovery`)
are on by default. See [Inbox and workflow flags on by default](#inbox-and-workflow-flags-on-by-default).
The [Workflow infrastructure auto-retry preview](workflows.md#workflow-infrastructure-auto-retry-preview)
uses the setting `featureFlags.workflow-infrastructure-auto-retry`. Only the operator can
change this flag because it authorizes additional Persona calls.
Settings > Feature flags controls these choices. The ai-conductor integration switch is unchanged.
Flags that have finished their lifecycle are listed in `RETIRED_FEATURE_FLAG_IDS`.
`lease-owned-slot-state`, `pooled-ignored-sweep` and `workflow-judge-repair-limits` are retired.
Saved choices for them are ignored and dropped on the next flag write. Native pools always use
[lease-owned slot state](worktrees-and-checks.md#lease-owned-slot-state), and
[per-judge repair limits](workflows.md#per-judge-repair-limits) are always active by default.

**Local Inspector** (`local-inspector-opt-in`) exposes the pre-PR workflow stage, its Command
tuning and the Local review setting in GitHub Inspector. It uses the repository workload
independently of the Persona repository access flag. Turning the flag off hides its authoring
controls and skips the stage when a saved workflow reaches it. It is an
[opt-in flag](#opt-in-flags): only its own switch turns it on. Its id moved from
`local-inspector`, now retired, so the upgrade that introduced it switched it off for every
operator, including those on alpha and those who had switched it on, and each turns it on again
by hand. See [Local Inspector Command](workflows.md#local-inspector-command-preview).

**Automatic Local Inspector recovery** (`local-inspector-recovery`) is a separate
operator opt-in. Enable all and Alpha updates leave it off. Its searchable key
`featureFlags.local-inspector-recovery` is protected because multiple timed calls
may add provider cost. It also requires Local Inspector, Local review and the
repository's Commands grant. Turning it off prevents new automatic reviews and
holds any unfinished automatic review. See [Automatic recovery](workflows.md#automatic-local-inspector-recovery).

**Pull request writing instructions** (`pull-request-writing`) is on by default (and is no longer
opt-in). It enables personal Markdown in the scoped writing reader and the [Markdown editor in Settings → Skills](skills-and-settings.md#edit-the-pull-request-skill).
Turning it off under **Settings > Feature flags > Advanced** returns new drafts to the shipped
instructions and keeps the saved personal copy
available when re-enabled. Workflows read the current selection after review. Publication checks stay active either way.
See [Pull Request workflow phases](workflows.md#pull-request-actions).

**Enterprise package recommendations** (`enterprise-packages`) lists packages under each coding
agent in Setup. Organizations can deploy their own [JSON catalog](enterprise-packages.md). It
stays a preview, off until chosen: with no deployed catalog it shows the bundled one, which is
Upstart's, so it is not turned on for every installation.

**Voice form fill** needs Voice addressing and an explicit choice on its own switch.
Enable all and Alpha updates leave it off. Only the operator can opt in to sending speech,
the four eligible Dispatch fields and available choices to model providers. Turning off either
flag stops active filling in every window and leaves the draft available for manual editing.

**Independent voice surface placement** (`voice-surface-placement`) is an
[opt-in flag](#opt-in-flags) that requires Voice addressing (`voice`). Enable all and Alpha updates
leave it off until chosen individually. Turning it off hides independent placement controls and
returns rendering to the single **Confirmation card** (`ui.voice.confirmation`) setting while
preserving saved independent placements in SQLite for when it is re-enabled. See
[Independent voice surface placement](voice.md#independent-voice-surface-placement-preview).

### Work streams

**Work streams** (`work-streams`, setting key `featureFlags.work-streams`) is a `default-on` flag
controlled only by the operator (switch it off under **Settings > Feature flags > Advanced**). When enabled, it activates cross-repository work streams across
the daemon API, dashboard, MCP tools, recurring missions, task sources, command palette, headless
launcher, and CLI (see [Work streams](work-streams.md) for product behavior and [CLI](cli.md) for
`mctl` commands). Switching the flag off keeps stored `tasks.work_stream_id`,
`schedules.work_stream_id`, and task source `defaults.workStreamId` assignments intact in SQLite
across unrelated edits, hides stream projections, MCP fields, CLI stream output, and UI surfaces,
refuses explicit stream selections, suppresses inheritance, closes active stream-filtered CLI
watches cleanly, and returns to an undivided fleet. On startup with the flag on and on every live
off-to-on transition, the daemon reconciles archived streams in a SQLite transaction before
serving reads or snapshots, reopening any archived stream that holds a non-terminal task
(`backlog`, `dispatching`, `running`, or `hibernated`) while leaving empty and terminal-only
archives unchanged.

**Clone repositories from GitHub** (`repository-clone`) is on by default, the second of its
[three pull requests](#three-pull-requests-per-flag); the third retires the flag after a release
ships this stage. An installation that never switched it gets the first-run card (while no
repository is indexed), the Repo field's clone row, the **On GitHub** group in the Repo picker,
Setup's **Sign in with gh** and **Clone folder** row, and `mctl clone`. A stored Off choice stays
off, including after an upgrade, until you switch it on or choose **Turn them on too** under Enable all.
Switch it under **Settings > Feature flags > Advanced**. Nothing is cloned, saved or trusted until
someone presses a button. See [Clone repositories from GitHub](configuration.md#clone-repositories-from-github)
and [Your first repository](setup.md#your-first-repository).

**Direct decision answers** (`inbox-direct-answers`) is on by default. Turn it off under
**Settings > Feature flags > Advanced** to return to the legacy option-only controls. While it is
on, every `request_input` choice question and every individual plan
decision (including final-bundle approval) offers one multiline answer/context textarea that can
submit text directly without selecting an option or **Chat about it**, and free-text-only
`request_input` cards stack a larger textarea above their action buttons. Selection-only
confirmations (such as product-issue publication and Goal amendments) keep their selection
requirement. Toggling the flag applies immediately in every open window and on daemon answer
validation without restarting, preserving any draft text already typed.

## Push-to-talk conversations

The `voice-conversation` preview starts off. Turn it on in **Settings > Feature flags**
with **Push-to-talk conversations** or **Enable all feature flags**. Turning on **Alpha
updates** also switches on **Enable all**. An individual Off choice takes precedence.
Both “talk to Sidekick” and “Sidekick, let’s talk” use this preview.

The preview needs Voice addressing, Spoken inbox announcements, playback, an available
speaker and a connected listener. Push-to-talk works with the current desktop listener.
[Always-on](voice.md#always-on-listener-qualification) requires a separately qualified audio route.
While connected, holds bypass dictation and the send countdown. The active session can
receive a live steer when supported and announce work milestones.
[Spoken answers](voice.md#spoken-answers-in-a-conversation) require a separate yes
after readback starts. Protected decisions stay manual. Switching the preview
off restores ordinary spoken delivery and announcement preferences. Turning off the preview
or either prerequisite ends the call in every window. It leaves accepted work, drafts,
the written transcript and inbox items in place. Turning it on again requires a new start.
The preview never enables [Conversation routing](voice.md#conversation-routing).
Choose it separately in **Settings > Voice > Listening** to hear other sessions’
new questions. Turn it off there to return to a single speaker.
See [Push-to-talk conversations](voice.md#push-to-talk-conversations-preview).

## What's new cards

See [when cards appear](ui.md#whats-new-cards) and
[how card acknowledgments work](event-stream.md#card-acknowledgments).

## Guided tours in Setup

**Guided tours in Setup** (`setup-tours`) is on by default. It replaces the **Help & tours** links
at the foot of the Settings sidebar with an illustrated **Guided tours** tab in **Settings >
Setup**. Turning it off, under **Advanced**, restores the sidebar links in every window. A tour
already running continues. **Browse tours** in the command palette and each tour's palette row
work either way. See [where to browse and start tours in Settings](ui.md#guided-tours).

### Promoted to default-on in 2.6.0

Achievements, Copilot and Guided tours in Setup moved from `preview` to `default-on` together.
An installation that never chose gets each on upgrade, with no Settings change; one that switched
a flag off keeps it off, and its switch is now under **Advanced**. Switching on Enable all, or
Alpha updates, keeps that off, as it does for every flag; only Enable all's **Turn them on too**
answer clears it and turns the flag back on. Achievements and Copilot each have a **What's new**
card, which waits until its flag is on. What changes on upgrade:

- **Achievements** count from the records already on the machine: the first dashboard opened after
  the upgrade shows one backfill summary dialog. Settings > Achievements gains its own **Show
  achievements** switch. See [Turning it on](achievements.md#turning-it-on).
- **Copilot** starts with the daemon and its tab appears on every page. Each launch runs one
  opening turn, before the person opens Copilot, and it wakes once a day; on a machine where
  neither Claude Code nor its fallback can run, it pauses with the reason and launches nothing. See
  [On by default](copilot.md#on-by-default).
- **Guided tours in Setup** moves Help & tours to **Settings > Setup > Guided tours**.

Enterprise package recommendations (`enterprise-packages`) stays a preview, by the operator's
decision: its bundled catalog is Upstart's, so an installation outside Upstart that turned it on by
default would be shown an Upstart-only package. An untouched installation shows no recommendations
section.

## Worktree evidence cleanup

[Worktree evidence cleanup](worktrees-and-checks.md#rebuildable-files-preview)
(`worktree-evidence-cleanup`, setting key `featureFlags.worktree-evidence-cleanup`) is a
`preview` flag controlled only by the operator. While it is on, removing a disposable Git worktree
deletes its [rebuildable ignored files](worktrees-and-checks.md#rebuildable-files-preview), such as
`node_modules` and build output, instead of moving them to `MISSION_HOME/worktree-ignored-evidence/`.
A recognised folder name is not enough: a folder where Git tracks files, or that holds a Git
repository, is kept. The files it keeps get a `.manifest.json`, and with
[automatic worktree cleanup](worktrees-and-checks.md#automatic-worktree-cleanup) on they
[expire](worktrees-and-checks.md#when-kept-ignored-files-expire). **Settings > Worktrees** lists the
due copies and offers the approval older ones need.

On its own, the flag also breaks down **Everything else** in **Settings > Storage > Overview**: a
**Removed worktrees** row, `workflow-repositories/` counted with workflow evidence, and the ten
largest remaining entries. See [Storage overview](storage.md#overview).

Turning the flag off takes effect at once: later removals keep every ignored file, nothing
already in `worktree-ignored-evidence` is purged, and Storage goes back to its eight categories.

## Worktree cleanup recovery

[Worktree cleanup recovery](worktrees-and-checks.md#cleanup-recovery-preview)
(`worktree-cleanup-recovery`) starts off. It requires **Automatic worktree cleanup**.
Turn it on to inspect outstanding cases, dismiss the card or single cases for a chosen period
and bring them back in Worktrees. Every finished worktree can be deleted from the card, one at a
time or by group, selection or all at once. A completed task with a single verified pool slot or
one-off Git worktree can also offer one-click Save. The older bulk cleanup route stays disabled.
It also enables reviewed record repair and [archive recovery](archives.md#recovering-a-missing-submission).
Turning it off restores the earlier Inbox controls and keeps case decisions, history
and holds for missing submissions. Turning off either gate invalidates unused
review tokens and stops pending ordinary retries. Turning it back on preserves
the old outcomes without scheduling new checks.

Before wider rollout, count refusals of the original Inbox cleanup route in
`mission.action.result` events with action `worktree.inbox_cleanup` and outcome
`refused` where telemetry is enabled. Retry controls are excluded. In
**Worktrees → Cleanup history**, count targets marked uncertain or out of retries
in the retained receipts. Check **Cleanup cases** for outstanding repairs.
There is no aggregate repeat-alert metric. Verify that a dismissed case stays
quiet through a recheck and restart. Roll back on an unexpected target, repeated
force, false success or renewed alert for an unchanged dismissed case.
Keep the receipt and uncertainty guards.

## Automatic worktree cleanup

[Automatic worktree cleanup](worktrees-and-checks.md#automatic-worktree-cleanup)
(`automatic-worktree-cleanup`) is on by default, and its mode starts **On**. The
operator chose this over Dry run in December 2026. Every class it acts on is acted on only after
its owner's proofs pass. Whatever is removed goes to a restorable holding area first, except an
empty pool folder, which holds nothing to restore and is removed outright. An installation that
never switched the flag off therefore starts cleaning up on upgrade; an explicit off choice stays
off, and its switch now lives under **Settings > Feature flags > Advanced**. A later release
retires the flag, following [three pull requests per flag](#three-pull-requests-per-flag).

**Settings > Worktrees > Automatic cleanup > Mode** offers **Dry run**, in which the sweep reports
without acting, and **Off**, which stops the sweep. **Settings > Worktrees > Task worktree retention**
has a separate **Pause task worktree retention** switch that holds automatic returns in every sweep
mode. Turning the feature flag off removes the sweep and the pause switch, and restores retention's
ordinary handling of checkouts. With the flag on, retention also stops archiving and
resetting a pool slot over local work or a local-only commit at its deadline, and holds it
instead; with the flag off, that archive-and-reset applies again. Neither deletes anything held: the holding area keeps its
entries until the sweep runs again in On.

## Factory Droid readiness preview

On **Settings > Feature flags**, turn on **Factory Droid preview** (`factory-droid-preview`),
then open **Settings > Setup > Factory Droid**. The flag is off by default; neither Enable all
nor Alpha updates turns it on. Turning it off hides the family without a restart. Dispatch,
models, and background jobs are unchanged, even when the flag is on.

- **CLI:** [Install Droid](https://docs.factory.com/droid-cli/quickstart) on the host running
  the Mission Control daemon. Setup checks `~/.local/bin/droid` and then searches the daemon's
  PATH. Set [`MISSION_DROID_BIN`](configuration.md#configuration) in the daemon environment
  to select a different executable. Setup shows the resolved path and its source.
- **API key:** On the daemon host, use your secret manager or a private editor to put only the
  Factory key in a regular file named `FACTORY_API_KEY` at the root of the daemon's state
  directory (`MISSION_HOME` if configured, normally `~/.mission-control`). The daemon's user
  must own it, with mode `0600`; symbolic links are not accepted. Do not add it to Agent
  environment, shell profiles, settings JSON or command arguments. For remote installs, use
  the remote daemon's account and state directory, not those of the machine with the browser.

Press **Re-check** after changing the prerequisites. Setup resolves the executable without
running it and checks only for a readable key, not whether Factory accepts it. No SDK load,
Droid process, or Factory network request happens from Setup. Remove the key file to clear the
reading, and revoke the key at Factory if it was exposed.

The default-off flag does not release interactive Dispatch on its own. The daemon
keeps launch and account catalog discovery unavailable until the CLI compatibility
and credential isolation checks in [#2393](https://github.com/teamupstart/mission-control/issues/2393)
are verified. Offline browser tests substitute only that release decision and use
a fake CLI that makes no network requests.

The Dispatch preview is for manually started, SDK-only Document sessions with one
repository, no after-work workflow or Persona, and no Mission Control tools.
Chat needs scheduling and dispatch tools, and Editable intent requires its own
tools, so neither is compatible with this plain-text path. Terminal handoff,
schedules, backlog automation and noninteractive runners are not part of the
preview. The model control lists enabled account IDs and the explicit effort
choices for the selected model; leaving both unset asks Droid to use its defaults.

The offline smoke test bundles Mission Control's [Factory connection probe](harnesses-and-terminals.md#factory-droid-sdk-probe).
It opens, closes, and resumes a session against a local executable fixture without sending a prompt.
Run `node scripts/smoke-factory-sdk.mjs "/path/to/Agent Mission Control.app"` to repeat the smoke
with a staged macOS app and its Electron runtime. A real Factory account and shell-tool and MCP
child credential inheritance require separate validation before dispatch. Factory is also not
offered as a background-job provider: an EC2-SSM host probe of Droid CLI 1.35.0 on Ubuntu 22.04
x86_64 found `ToolSearch`, `Script`, and `Execute` available despite `--require-folder-trust`, and the
CLI rejects an empty `--only-tools` list. No tool invocation was attempted, so zero-tool execution,
invocation refusal, and credential isolation remain unproven; see
[Models](models.md#the-background-jobs) and issue #2398.

## Operator controls

Open **Settings > Feature flags**, directly after Setup. Preview features appear in one
searchable list; filter by name, description, keyword or id. Every click applies immediately
in every open window, with no Save button or restart. A refused write rolls back and shows an
inline error. Preview features are off until enabled individually or through the master switch.
With no preview declared the panel shows its empty state instead of a list.

**Headless mode** (`headless-mode`) enables Claude Code session control and lets you install the [background service](background-service.md#the-preview-flag) with separate consent. Disabling the flag stops and unregisters both service jobs. It ships off
until chosen. [Setup and doctor](headless-mode.md) enable the flag, install the mod, and report
problems. `mctl setup --off` disables the flag without uninstalling the mod. With it off, every
`/dispatch/*` route answers 404 and the `home-dispatch-v1` health capability is absent. While it is on, its row
has an expandable `mctl setup` sub-menu that checks and fixes the install; see
[Set up from Settings](headless-mode.md#set-up-from-settings).

`headless-mode` is the one flag for everything headless: the launcher menu and Claude's own `mctl run`, the `ctrl+x` keyboard shortcuts, `/mission-control-answer`, and the pane all turn on and off together with it. The one preview layered on it is
[One-press shortcuts](headless-mode.md#one-press-shortcuts-preview) (`one-press-shortcuts`), which does nothing while Headless mode is off. The Workflows and Residents tabs and chat
in the [Mission Control pane](headless-mode.md#the-mission-control-pane) are part of it: the residents,
transcript, transcript stream and send routes answer, and `home-dispatch-pane-extras-v1` is listed in
`GET /api/health`, exactly while Headless mode is on. The earlier `headless-pane-extras`, `modv2-launcher`, `modv2-keys` and `task-proposal-card` previews are
retired: each id is in `RETIRED_FEATURE_FLAG_IDS`, a stored choice for it is ignored and dropped on the
next flag write, and Settings no longer lists it. `test/home-dispatch-routes.test.ts` fails if a
dispatch route answers with the flag off, and `e2e/specs/headless-mode-extras.spec.ts` covers the
live toggle.

**Enable all feature flags** opts in to current and future preview features, except opt-in flags, while preserving
individual choices. If you previously switched anything off, enabling it asks: **Keep them
off**, **Turn them on too**, or **Cancel**. Cancel and Escape write nothing. Turning the master
off keeps individually enabled flags on. **Advanced** starts collapsed and contains features
that are on by default, with a count of those switched off. A filter matching only Advanced
opens it. Settings search can toggle individual flags; the master result opens its panel.

Switching on **Alpha updates** at the top of **Settings → Setup** also switches on
Enable all, so an alpha operator gets every current and future preview feature by default,
except [opt-in flags](#opt-in-flags). It is
the same write as the master switch without "Turn them on too": flags you switched off stay off.
Switching alpha off changes no flag, and you can still switch Enable all or any flag off while
on alpha. Alpha is saved first and stays on if that write fails, because the alpha
switch must keep working while the daemon is down. The message below the checkbox says
Enable all could not be switched on and offers **Retry**. That failure survives moving between
Settings categories, and a pending write never locks the alpha switch. A write that gets no
answer within 10 seconds counts as failed, so Retry is never stuck behind a stalled request.

## Definition and resolution

Declare flags in `src/shared/feature-flag-registry.ts`. It exports `FEATURE_FLAGS`,
`RETIRED_FEATURE_FLAG_IDS` and one `<FLAG>_ID` constant for each flag whose gates need to name it
(for example `HEADLESS_MODE_FLAG_ID`, `HEADLESS_PANE_EXTRAS_FLAG_ID` and `SHAPER_SIGN_IN_FLAG_ID`), so a gate imports the id instead
of respelling it. It holds data
only, so a test build can substitute it without replacing logic; a substitute keeps those constants.
Each definition has `id`, `label`, `description`, `stage` and `keywords`. An id is kebab-case,
at most 64 characters. `FeatureFlagId` is derived from the tuple.

The `featureFlags` app_config entry stores `{ enableAll, overrides }`, defaulting to
`{ enableAll: false, overrides: {} }`, with at most 512 boolean overrides. There is no database
migration. `src/shared/feature-flags.ts` owns schemas and all resolution and intent logic.

| Stage | Enable all | Stored choice | Resolved |
| --- | --- | --- | --- |
| preview | off | none | off |
| preview | off | on | on |
| preview | on | none | on |
| preview | on | off | off |
| default-on | either | none | on |
| default-on | either | off | off |

An opt-in preview (`optIn: true`) ignores Enable all: with no stored choice it resolves off.

A stored choice wins over the stage and master switch. Setting one flag always stores its
choice, even if it matches its default. On then off with the master off therefore leaves an
explicit off, which a later master-on keeps. `explicitlyDisabledFeatureFlags` lists known
flags with that stored false for the confirmation dialog.

Resolution never reads the update channel. Opting in to alpha changes flags only through the
dashboard, which follows a successful alpha opt-in with the `{ kind: "master", enabled: true }`
intent below; the daemon still has no reader for the desktop's update preferences. Only Enable
all makes new preview features come on by themselves.

Unknown ids never enable a feature, but their stored choices survive writes, so downgrading
and upgrading does not erase preferences. Retired ids are dropped on the next write and must
never be reused. Otherwise an old choice could disable an unrelated new feature.

### Opt-in flags

Mark a preview `optIn: true` when it must stay off until each operator chooses it, even with
Enable all or Alpha updates on. Its Settings row says so. To switch an existing flag off for
everyone, including operators who had turned it on, give it a new id and append the old one to
`RETIRED_FEATURE_FLAG_IDS`: the old stored choice no longer resolves, and the next write drops
it. Local Inspector (`local-inspector` to `local-inspector-opt-in`) did both.

## Writes and live gates

`GET /api/feature-flags` and `PUT /api/feature-flags` return `{ config }`. PUT accepts one intent:

- `{ kind: "flag", id, enabled }` records a known flag's choice. Unknown ids return 400.
- `{ kind: "master", enabled, enableDisabled? }` sets the master and keeps individual choices.
  With both booleans true it also clears false overrides for known ids, in the same write.
  Unknown choices remain intact. The Settings panel asks before requesting this clearing.

The daemon's `src/server/feature-flags/index.ts` owns persistence and a cache scoped to its
SQLite connection. `getFeatureFlagsConfig` returns an immutable value. Successful writes
update it before notifying listeners. Changes are delivered in commit order: if a listener
makes another choice, every listener receives the first config before the next config.
Each callback receives the immutable config for its change; a fresh read can already see a
newer committed choice. Listener failures are logged without failing the write or stopping
other listeners. A settings restore reloads that same cache and publishes it.

Daemon startup connects `onFeatureFlagsChanged` to Registry once and unsubscribes on shutdown.
Every write through `applyFeatureFlagIntent` and every `reloadFeatureFlags` therefore reaches
open windows through that subscription. Routes and restore code do not publish separately.
Both intent validation and daemon gates use the imported registry. Tests substitute that
module for both readers and writers, rather than supplying a separate route definition list.

Every gate takes effect without a restart:

- `featureEnabled(id)` is the daemon reader. Check it for each new operation.
- `requireFeature(id)` gates a Hono route group, returning 404 with `{ error, feature }` when off.
- `onFeatureFlagsChanged(listener)` lets a watcher or poller start and stop immediately.
  Subscribe and reconcile its initial state, and call the returned unsubscribe on shutdown.
- `useFeatureFlag(id)` reads the dashboard's event-stream config through its provider in App.
  Pure data builders take resolved flags as arguments instead of freezing them at module load.

Disabling a feature prevents new work and hides its surfaces. It deletes no data, consent or
configuration. Each feature documents what it does with work already in flight. The Foreman
worker still never reads SQLite: pass any flags it needs from the daemon. Electron startup
behavior is outside this system.

The `feature_flags` event carries the whole bounded config; identical frames are suppressed.
The snapshot's `featureFlags` hydrates reconnecting windows. Before the first snapshot the
dashboard uses defaults. The `feature-flags` backup domain is optional in older snapshots;
restoring one without it leaves current choices alone. Its surface is `settings`; the persisted id is unchanged.

## Three pull requests per flag

1. Add a `preview` definition. Gate every daemon and dashboard entry point, and subscribe
   long-lived work. Test off and on; the suite's default remains previews off. Document the
   flag in the feature's guide. The first real flag also owes a browser assertion against the
   shipped registry that its Settings row appears and toggling it changes a second window
   without reloading.
2. Change its stage to `default-on`. Untouched installations get the feature, while an
   explicit off stays off. The panel lists this stage under Advanced. Test the default
   behavior without enabling the flag first.
3. Delete the definition and append its id to `RETIRED_FEATURE_FLAG_IDS`. Run typecheck and
   remove each gate and off path it identifies. Remove off-state tests and obsolete flag
   documentation. Stored choices disappear on the next flag write.

Do not skip the default-on release: it gives operators a way to disable a problem before the
feature becomes permanent. Removing a flag makes the feature unconditional by deleting its
gates, not by resolving an unknown id as on.

### Preview exception for What's new cards

The operator approved a one-time exception to the preview policy for the
[What's new card stack](ui.md#whats-new-cards). A separate preview switch would
hide announcements for released features that need no opt-in. The exception
covers only the stack. Each announced feature keeps its own rollout rules.

### Workflow history retention starts at default-on

The operator approved an exception to the preview stage for `workflow-history-retention`.
Existing installations enable age-based cleanup on upgrade. A valid saved history duration
still applies, and installations with no saved duration use 30 days. The first sweep can
delete eligible history that the legacy newest-runs floor protected and cancel stale blocked
runs that are eligible for cleanup. Operators can select the legacy policy by turning off
**Workflow history retention** under **Settings > Feature flags > Advanced**.
See [workflow retention safeguards](workflows.md#retention-history-exports-and-workflow-health).

### Five previews on by default

In December 2026 the operator moved five previews to `default-on`. The four flags below still
have switches under **Settings > Feature flags > Advanced**. An installation with no stored
choice gets those features on upgrade. A saved Off choice stays off until you switch it on or
choose **Turn them on too** under Enable all.

The other preview, [Lease-owned slot state](worktrees-and-checks.md#lease-owned-slot-state), is
now always on for native slots. On a slot with no prepared-layer record, the next lease clears
ignored output outside saved **Preserved dependency paths**, then runs setup and the dependency
claim to record a fresh layer. [Recorded env copies](worktrees-and-checks.md#env-files) leave
with the lease even when a saved path matches them.

- **Managed session completion** (`managed-session-completion`) was opt-in, so Enable all and
  Alpha updates never turned it on. Running sessions enroll as the daemon next observes them, and
  an enrolled session offers Complete in place of Kill.
- **Leftover checkouts** (`leftover-checkouts`) lists ownerless folders, dead registrations and
  empty slot folders in Settings > Worktrees. Manual removal requires Preview and Execute. The
  list excludes folders in use by a process. [Automatic worktree cleanup](#automatic-worktree-cleanup)
  is a separate preview.
- **Resident names on cards** (`resident-card-names`) shows the two Display checkboxes. Both start
  unchecked; a style saved earlier shows again.
- **Resident model fallback** (`resident-model-fallback`) applies every saved fallback, including
  the ones the built-in residents ship with. Sidekick, Agent Shepherd and Bug Fix Inspector move
  to GPT-6.1 Terra on Codex at extra-high effort when a turn ends because Claude reached its usage
  or spend limit. Copilot moves to the same fallback then too, and also at launch while Claude Code
  is missing or signed out. Nothing moves when the flag changes: a resident moves at its next
  launch or at the next turn that ends on usage exhaustion, only when Codex is installed and
  signed in, and within its loop's caps. From then on the run spends on your Codex account. Every
  move shows the fallback chip on the resident's card. A resident that uses all native MCP
  sources, as Sidekick, Agent Shepherd and Copilot do, also files an informational Inbox report,
  "<name> switched to Codex"; one on pinned sources, as Bug Fix Inspector is, posts no notice for a
  move that succeeds, so the chip is its only sign. A move that is refused leaves the run on its
  primary and shows "Fallback blocked". The reason is printed in the resident's console and on
  expanded Residents drawer cards, and appears on hover in the Residents dock and on the Board. The off switch is under Advanced; what it does to a run already on its fallback is in
  [Model fallback](residents.md#model-fallback).

### Inbox and workflow flags on by default

In December 2026 the operator moved nine previews to `default-on`: the inbox flags
`inbox-title-bar`, `inbox-file-previews` and `inbox-launch-failures`, and the workflow flags
`ensemble-live-review`, `workflow-decision-recording`, `workflow-session-recovery`,
`workflow-persona-model-fallback`, `persona-repository-access` and `inspector-review-recovery`.
Each keeps its flag and its off switch, now under **Settings > Feature flags > Advanced**. There is
no migration: resolution reads the new stage.

- **An install that never chose** gets all nine on the first start after the upgrade, whether or
  not **Enable all feature flags** or **Alpha updates** is on. For operators on alpha or with
  Enable all on, only `inspector-review-recovery` changes, because it was the one opt-in preview.
- **An explicit off stays off.** A flag switched off before the upgrade, including one switched
  off while Enable all was on, keeps its stored off and still counts in Advanced's **turned off**.
- **The inbox on first open.** The title bar's **to answer**, **snoozed** and **to read** segments
  give way to the [Inbox mark](attention-and-alerts.md#inbox-in-the-title-bar), <kbd>i</kbd> opens
  the Inbox, Settings > Inbox appears, checkout links in questions open over the inbox, and open
  launch failures are listed in a **Did not start** section. The daemon copies the old **Agent
  reports are listed in the inbox** switch into the Reports category once, at that first start,
  so turning reports out of the inbox carries over. A mute does not: under the flag a mute
  silences notifications only, so the unread reports of agents muted before the upgrade are
  listed again. Dismiss them or turn the Reports category off. The operator chose this over a
  one-time migration of mutes. A [What's new card](ui.md#whats-new-cards), **One Inbox in the title
  bar**, announces the change from 2.6.0 while the flag is on, says that muted agents' reports are
  listed again, and offers a shortcut to Settings > Inbox; a new installation skips it.
- **Workflow Persona model fallback** resumes, at that first start, submissions already blocked
  by a confirmed Claude usage limit, so those reviews continue on Codex, with Codex's
  configured Persona model, without a click. Switch the flag off before upgrading to keep them
  blocked.
- **Workflow recovery from sessions** sends one hidden note to the live session that owns a run
  blocked with a recovery move the next time that run is evaluated, once per stop.
- **Persona repository access** grants nothing by itself: every Persona stays at **No repository
  access** until an operator chooses **Read-only repository access** and publishes a new workflow
  version. A read grant that was published while the flag resolved on (through Enable all, say)
  and later left blocked because the flag resolved off becomes live again, so a retried run of
  that version reads the captured checkout. A read-enabled reviewer gets read-only, scrubbed
  access to the submission's captured checkout through the repository MCP tools only, and its
  content reaches that reviewer's model provider. Switch the flag off to keep every reviewer
  prompt-only.
- **Inspector review recovery**, **Live review for ensemble winners** and **Workflow decision
  recording** only make a control available. Nothing runs until the operator uses it, and a Live
  handoff still needs Live delivery and **Workflows act** trust.

### Focused Inbox and Scout reports on by default

In December 2026 the operator moved [Focused Inbox](#focused-inbox) (`focused-inbox`) and
**Scout reports in Inbox** (`inbox-scout-reports`) to `default-on`. Each keeps its flag and its off
switch under **Settings > Feature flags > Advanced**, and only the operator can change either one.
There is no migration: resolution reads the new stage. An install that never chose gets both on the
first start after the upgrade. An explicit off stays off.

- **Automatic summaries can spend model usage.** Focused Inbox defaults
  `ui.inbox.automaticSummaries` to on, so eligible unread Replies in one conversation are sent to
  that conversation's verified original provider to be summarized. Only Replies filed after the
  activation are eligible. Opt out in **Settings > Inbox**, or switch Focused Inbox off.
- **New sessions** receive Report writing guidance that matches **Written detail**.
- **Scout sessions** can pass `sendToInbox: true`. Nothing is posted unless a session asks.

### Recorded exception: 23 previews retired without a default-on release

In December 2026 the operator retired 23 previews straight from `preview`, without a
default-on release, and confirmed the full removal when asked to choose between it and a
default-on release:

- Session settings through MCP (`session-settings-mcp`)
- Agent environment (`agent-environment`)
- Change pinned plan revision (`pinned-plan-change`)
- Resident active hours (`resident-active-hours`)
- Automatic PR branch updates (`automatic-pr-branch-update`)
- Hibernate tasks (`task-hibernation`)
- Session control requests (`session-control-requests`)
- Fold the drawer's Profiles (`resident-profiles-fold`)
- Ask without stopping (`async-input`)
- Counts on Idle rail sections (`idle-rail-section-counts`)
- File plan decisions (`filed-plan-decisions`)
- MCP call attribution (`work-unit-id`)
- Awaiting background work (`session-awaiting`)
- Reports and inbox upgrades (`inbox`)
- Unified split inbox (`inbox-split`)
- Stalled section in Idle (`idle-stalled`)
- Recurring missions through MCP (`mcp-schedules`)
- macOS Terminal (`macos-terminal`)
- Background reasoning effort (`background-reasoning-effort`)
- Markdown questions (`markdown-questions`)
- Seven-day worktree cleanup (`seven-day-worktree-cleanup`)
- Reclaim orphaned task worktrees (`orphaned-worktree-reclaim`)
- Return worktree pool slots automatically (`native-lease-auto-return`)

Their ids are in `RETIRED_FEATURE_FLAG_IDS`, so none of them can be switched off from Settings.
Two brakes remain outside this registry:

- `MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` evaluates the two worktree reclaim classes
  with read-only evidence and returns nothing.
- Settings > Trust still gates session settings through MCP.

This exception does not change the rule for any other flag.

### Voice practice ships behind the voice flag alone

The operator chose to ship [voice practice](voice.md#voice-practice) gated only by `voice`, with no
preview flag of its own. Only an enabled `voice` lists the tour or allows practice agents to
start. With Voice off, the practice card links each saved preference to its read-only control
in **Settings > Voice**. This practice-only view offers explicit activation before editing.
**Open Voice setup** in practice leads directly to **Settings > Setup >
Voice**. The pane offers **Turn on Voice addressing** using the same flag as **Advanced**.
Its model and microphone checks appear only after activation. Practice agents can always be stopped.
This exception does not change the rule for any other feature.

### Copilot daemon environment ships behind the copilot flag alone

The operator chose to ship Copilot's read-only
[daemon environment tool](copilot.md#reading-the-daemon-environment)
(`copilot_get_daemon_environment`, `POST /mcp/copilot/environment`) gated only by the existing
`copilot` flag (`requireFeature(COPILOT_FLAG_ID)`), with no separate preview flag or Settings UI
row. Turning `copilot` off disables the route (404) together with the rest of Copilot. This
exception does not change the rule for any other feature.

### Voice is on by default

In December 2026 the operator moved nine voice previews to `default-on`: Voice addressing
(`voice`), Voice first-preview hold, Voice prefix recovery, Voice card fill without a name,
Voice custom words, Spoken inbox announcements (`voice-spoken-replies`), Voice replies in the
inbox, Speaker overlay and Spoken answer length. Voice form fill (`voice-form-fill`) stays an
[opt-in](#opt-in-flags) preview, because it is the operator's consent to send speech and
Dispatch draft fields to model providers. Each flag keeps its switch under **Settings > Feature
flags > Advanced**, and each still needs the flags it names: the eight others need Voice
addressing, and Replies, Speaker overlay and Spoken answer length also need Spoken inbox
announcements.

On upgrade, an installation that never chose a voice flag gets it. An explicit off stays off,
including after Alpha updates switches on Enable all. **Enable all > Turn them on too** clears
explicit offs, as it does for every flag. Turning Enable all off changes no default-on flag.

The flag only makes voice available. It never listens, asks for a permission, downloads, or
speaks by itself:

- **An untouched installation** sees **Settings > Voice**, the **Voice** family in
  **Settings > Setup**, and the voice state in the status line, which reads **Not listening**
  with **Open Setup**. The speech model reads **Missing** until the operator presses
  **Download**. Nothing downloads at startup: the recognizer and the Mission Control voices are
  fetched only from that button or from choosing a voice.
- **The microphone.** Only the macOS desktop app starts a listener. It needs the verified speech
  model and granted microphone permission (`src/main/voice-state.ts`). It asks macOS for the
  microphone only once the model has verified. The daemon never launches a listener.
- **Speaking.** Announcements and direct answers play only through a running listener in a
  downloaded Mission Control voice. Routing questions and samples follow a spoken capture or
  **Play sample**. **Speak replies aloud** (`speech.playback`) and the `spokenReplies.*`
  defaults are unchanged. A message you send an agent carries the `spoken_reply` request line only
  while a session voice could speak the answer (see
  [Direct spoken answers](voice.md#direct-spoken-answers-preview)), so an installation without a
  listener and downloaded voices adds nothing to what its agents receive.
- **Model routing requires an explicit choice.** The shipped default and Enable all leave
  ambiguous speech for the operator to resolve. Only an explicit `voice: true` override
  allows key providers and the signed-in Codex job to receive text. Switching Voice addressing
  on or choosing [Allow model routing](voice.md#the-model-step) saves that choice.
- **Names change for everyone.** A task launched without a call sign is given an
  [automatic call sign](voice.md#automatic-call-signs) when one is free, and while `voice` is on that call sign names
  the agent in the inbox, on cards, in alerts and report notifications ("Juniper's back: …"), in the
  Away digest and as a report's author, ahead of the task's title. The operator accepted this on
  every installation. Switching Voice addressing off returns those places to the task's title.
- **A long-time user who never used voice** sees the same as an untouched installation the
  first time they open Settings. Someone who once downloaded the model and allowed the
  microphone, for example through Enable all, and later turned Enable all off without touching
  the Voice switch, has no stored choice. That installation listens again in its saved
  listening mode (Always-on unless changed) once the desktop app reconnects. The menu-bar
  microphone and the mode line show it. Mute, Push-to-talk or the Voice switch stop it.
- **Linux, other platforms, the browser and headless daemons** never start a listener. Settings
  > Voice reads **Not listening** with its reasons, and Setup's voice rows are optional, so no
  banner or error appears.

A session reaches settings through MCP only after the operator turns on **Allow sessions to
access Mission Control settings** in **Settings > Trust** in the desktop app. Trust starts off
when there is no saved choice.

A permitted session can change individual flags whose registry entries allow session writes.
For example, setting `featureFlags.resident-card-names` to `false` updates every open
dashboard. Enable all, override resets, workstation capture flags and flags that confer
authority require an operator. Each new feature flag declares its session policy in the
[flag registry](../src/shared/feature-flag-registry.ts).

## Editable intent on upgrade

**Editable intent** is on by default on fresh installs and upgrades. No settings migration runs.
A missing choice now resolves on with either value of **Enable all**. An explicit on or off
still wins, including an off seeded at installation. Change it under
**Settings > Feature flags > Advanced**. **Relayed Goal amendments** (`relayed-goal-amendments`)
is a separate default-on flag with its own choice under **Advanced**. Enabling Editable intent gives
no permission to amend another session's Goal.

- **Existing conversations.** Open the [Intent tab](sessions.md#the-intent-tab) with Shift+I or
  the Goal line. The upgrade leaves the current objective and its history alone. It creates no
  proposals from past decisions. New or still queued instructions in a judged session can now
  prompt an [Inbox card](sessions.md#intent-cards). Existing per-task **Stop asking** grants
  still apply to classifier and session proposals. [Foreman mismatch cards](foreman.md#editable-intent-mismatch)
  still require your decision, as does a session proposal that would lift an operator-only
  handoff hold. The [Foreman list](foreman.md#intent-changes-nobody-clicked) can show earlier
  changes made without a click.
- **Pending work.** Once the session is restored, a still-current open proposal remains actionable
  or becomes actionable again. It pauses further classification, prompted completion, automatic
  evidence preparation and workflow resumption. Manual submission and Foreman's completion
  claim are refused with the card id. The session can keep working. Review the card in the Inbox,
  then retry a refused submission. The upgrade neither answers the card nor cancels work.
  Stale or settled proposals impose no hold. A pending comparison of the two texts can run
  through the Goal model when the session returns.
- **Runs and later conversations.** The upgrade does not rewrite frozen run intents or start
  rounds. Operator edits, reverts and approved changes reach eligible live runs for the next
  round. For a run left behind by an automatic change, use
  [Apply to this run](workflows.md#a-run-adopts-an-approved-intent). A task's next conversation
  inherits the last applied intent from an earlier conversation if that change is newer than
  the saved prompt. This includes changes recorded before the upgrade.
- **Permissions.** Only the operator can edit, answer or grant **Stop asking**. The
  [headless routes](headless-mode.md) still require Headless mode and the operator's CLI.
  Eligible launches and resumes can pre-approve `get_intent` and `propose_intent_change`.
  Launch guidance and tool permissions already issued do not change in place. The daemon still
  checks the flag and caller on each request. Proposing requires the session's own credential.
  A new card requires a Foreman invitation or a bound workflow. The flag does not enable
  Foreman, Headless mode or automatic workflow delivery.

**Turning it off** hides the session tab, shortcut, adoption controls and Foreman list. Intent routes and
tools refuse requests. No new cards, mismatch drafts, adoptions or carry-overs are made.
Open cards remain on record but cannot be accepted and no longer hold work. Dismissing one
closes it without changing intent. A waiting classifier instruction can be processed normally,
and unrelated holds still apply. Turning the flag back on restores the hold only for a card
that is still open and current. The change log continues recording objective changes, and
saved grants, operator confirmations and prior run adoptions are retained. The existing schema
upgrades for intent history, cards and run adoptions (127, 131 and 132) run regardless of the flag.

## Shipped flags

| Id | Stage | Gates | Guide |
| --- | --- | --- | --- |
| `scout-reader-layout` | preview | On the Scouts page, the reader's **Full reader** / **Show prompt** toggle and its <kbd>]</kbd> shortcut, the draggable divider under the prompt text, and the `ui.scoutHeaderCollapsed` and `ui.scoutPromptHeight` settings in session settings. Off, the reader is as it was and saved values are kept. Not gated: <kbd>↑</kbd> and <kbd>↓</kbd> scrolling a focused prompt trail instead of changing reports | [Scouts](archives.md#giving-the-report-more-room-preview) |
| `repo-setup` | preview | The repository setup routes (`GET` and `POST /api/repos/setup`, `GET /api/repos/setup/never`), `POST /dispatch/repo-setup` and `POST /dispatch/repo-setup/pending` (also behind `headless-mode`), and the `repoSetup` block and `repoSetupPending` flag in a Claude Code registration answer. Off, the `/api` routes answer 404 with `feature: "repo-setup"`, both `/dispatch` routes answer the same once it passes the `headless-mode` gate (with headless mode off it answers that gate's 404, naming `headless-mode`; see [Routes](repo-setup.md#routes)), and no answer carries the block or the pending flag. Not gated: the schema 171 migration, the shared contract, the gatherer's `checkRepositorySetup` and the move of the tree readers to `src/server/util/git-tree.ts` | [Agent setup for a repository](repo-setup.md) |
| `setup-tours` | default-on | An illustrated tour gallery with a Start button for each tour, in place of the Settings sidebar's Help & tours links | [Guided tours](ui.md#guided-tours) |
| `achievements` | default-on | The achievements tracker and its backfill, `GET /api/achievements`, the dashboard's tour signal (`POST /api/achievements/tour`), the `achievements` event, the ✦ title-bar glyph and its Display > Title bar row, the `#/achievements` page, Settings > Achievements and the palette's Achievements row. Off, nothing is tracked or written, the routes answer 404, none of those surfaces renders (`#/achievements` lands on the fleet), and stored unlocks are kept | [Achievements](achievements.md) |
| `copilot` | default-on | The Copilot system resident and its docs lookup routes. On, the daemon's supervisor starts Copilot's one live run when the daemon starts, relaunches it when it ends, and restarts it on new settings. The `builtin:copilot` profile is listed and launchable by that supervisor alone, the Residents page shows its **Copilot** section, and its overrides routes (`/api/residents/profiles/builtin:copilot/overrides`) serve it. The lookup routes are `POST /mcp/copilot/docs/search` and `POST /mcp/copilot/docs/read`, behind `copilot_search_docs` and `copilot_read_doc`. Off, the supervisor stops relaunching and ends the live run when it is next idle, the profile is neither listed nor launchable, the section is not shown, and the overrides and lookup routes answer 404. `GET /api/copilot/status` answers either way and reports whether the flag is on. Not gated: the generated knowledge digest and `dist/copilot/docs-index.json`, which every build carries. Copilot itself can never switch the flag off | [Copilot](copilot.md) |
| `outcome-ledger` | preview | The outcome ledger's completion write (one `task_outcomes` row per task completion, from both writers of `done`), the durable `session_retro_corrections` signal and its 180-day startup prune, the retro report route (`POST /mcp/retros/outcome`, behind `report_retro_outcome`), and `GET /api/outcomes`, `GET /api/outcomes/:id` and `GET /api/lessons`. Off, nothing is written, the routes answer 404, and completion behaves as before. Not gated: the schema 121 and 122 migrations that create the empty tables, the `report_retro_outcome` tool and its launch grant, the retro skill's reporting step, and the review id on a waited `request_plan_decisions` result | [Outcome ledger](outcome-ledger.md) |
| `inbox-title-bar` | default-on | The Settings > Inbox category and its `inbox.categories` setting, the one-time copy of **Agent reports are listed in the inbox** into its Reports category, `/api/attention/snoozes` (list, Remind me later and Show now), a Stuck row's **Remind me later** and its rule-scoped **Dismiss**, a report's **Dismiss**, report mutes that silence notifications only, the title bar's Inbox mark that replaces **to answer**, **snoozed** and **to read**, **need you** and **working** counted as the Board's columns count them, the Needs you header's ask dots, and the <kbd>i</kbd> key. Off, the inbox, its counts and the alert popover's switch are as they were, and stored snoozes, categories and rule dismissals are kept | [Inbox categories](attention-and-alerts.md#inbox-categories), [Inbox in the title bar](attention-and-alerts.md#inbox-in-the-title-bar) |
| `enterprise-packages` | preview | The Recommended packages section under each agent in Settings > Setup > Agent CLIs, read from `MISSION_HOME/enterprise-packages.json` or the bundled `config/enterprise-packages.json`, and the catalog error line. Off, no section or error renders and the catalog is not read. Nothing is fetched over the network either way | [Enterprise package recommendations](enterprise-packages.md) |
| `inbox-file-previews` | default-on | Opens checkout links in questions and plans over the inbox. Off, links open the session’s Files tab. | [Attention inbox](attention-and-alerts.md) |
| `inbox-launch-failures` | default-on | The attention inbox's **Did not start** section, one row per open launch-failure group with its reason, attempts, next step and the launch failure's own actions, and the top bar's **did not start** opening the inbox on the newest row. Off, the inbox and **did not start** are as they were. Dismissal is the launch failure's own either way | [Did not start](attention-and-alerts.md#did-not-start) |
| `session-scoped-skills` | default-on | The private per-session skill folder for Claude, Codex, Pi and Gemini sessions Mission Control launches or resumes: Claude's `--add-dir` on terminal launch and resume and `additionalDirectories` on SDK launch, relaunch and restore, with the one-time Claude folder-trust record for the folder root; Codex's `skills/extraRoots/set` call on SDK launch and restore, and its private `CODEX_HOME` on terminal launch and resume; Pi's `--skill` on terminal launch and resume and `additionalSkillPaths` on SDK launch; Antigravity's private `--gemini-dir` with a real `skills` folder; the required-skill gate's per-session answer; the removal of Mission Control's links from the global skills folders of every harness with per-session delivery, with the one-time attention-inbox notice; and the Settings > Skills switch that writes them back. Off, no folder is made, the global links are written as before, and launches and gates are unchanged; a running session keeps the folder it started with. Not gated: updating and sweeping folders that already exist | [Session-scoped skills](skills-and-settings.md#session-scoped-skills) |
| `leftover-checkouts` | default-on | The Leftover checkouts group in Settings > Worktrees, `leftovers` in `GET /api/worktrees` and `GET /api/worktrees/leftovers`, the `removeLeftovers`, `pruneRegistrations` and `removeEmptyOrdinals` previews and their execution, a pool's **Remove N empty folders**, and Storage's link to the group. Listing reads only. Manual removal requires Preview and then Execute, which rechecks owners, occupancy and Git state. Off, the group, the pool control and the link are hidden, the route answers 404, and the server refuses manual previews and executions. Automatic worktree cleanup is unchanged | [Leftover checkouts](worktrees-and-checks.md#leftover-checkouts) |
| `managed-session-completion` | default-on | Enrolling new and observed sessions in managed work episodes, the Board's Session history with Resume and Complete, Complete in place of Kill for an enrolled session, recovery diffs and guarded checkout return for ended episodes. Off, no new episode is enrolled and Kill is offered as before; enrolled episodes and their return obligations are kept and still processed | [Managed session completion](#managed-session-completion) |
| `focused-inbox` | default-on | Inbox volume controls and **Written detail** in Settings > Inbox, the Inbox header's settings button, written previews for Replies and Reports, verified speech delivery and held replay, conversation grouping and linked Reports, automatic summaries, and Report writing guidance for new sessions. Off, the Inbox, its settings and new-session guidance are as they were, and saved preferences and filed Replies are kept | [Focused Inbox](attention-and-alerts.md#focused-inbox) |
| `inbox-scout-reports` | default-on | `sendToInbox` on `submit_scout_artifacts`, and the inline and expanded document and evidence readers on Inbox reports. Off, an opted-in submission is refused, the previews are hidden and read state is kept | [Send a scout to Inbox](archives.md#send-a-scout-to-inbox) |
| `inbox-direct-answers` | default-on | Multiline direct free-form answer/context textarea on every `request_input` choice and individual plan decision, plus stacked actions on free-text `request_input` cards. Off, choice questions keep their option-only controls and draft text stays intact | [Feature flags](#feature-flags) |
| `storage-ledger` | default-on | Persists allocated storage usage and full-check schedules across daemon restarts. Off, measurement runs walk-only without reading or updating the ledger | [Saved usage and walk history](storage.md#saved-usage-and-walk-history) |
| `relayed-goal-amendments` | default-on | Exposes a running implementation session's resolved Goal to verified controllers and lets them propose Goal amendments confirmed in the attention inbox. Off, `read_sessions` omits `goal` and `propose_goal_amendment` is refused | [Confirming a relayed Goal amendment](sessions.md#confirming-a-relayed-goal-amendment) |
| `worktree-cleanup-recovery` | preview | Inspect, save or delete finished worktrees in Inbox, one or several at a time, and dismiss them or the card for a period (`POST /api/worktrees/inbox-cleanup/snooze`). Reopen cases in Worktrees. Requires automatic worktree cleanup. | [Cleanup recovery preview](worktrees-and-checks.md#cleanup-recovery-preview) |
| `system-notifications` | preview | Mission Control's own alerts: the inbox's **System alerts** section, its category in Settings > Inbox, its count in the title bar and tray, its snoozed rows, the Away digest's lines for it, **System alerts notify** in the alerts popover (off until you turn it on), and `POST /api/system-notifications/:id/acknowledge`, `/fix` and `/retry`. Off, the routes answer 404, nothing is drawn, counted or announced, and alerts raised meanwhile are kept for when it is turned on | [System alerts](attention-and-alerts.md#system-alerts-preview) |
| `worktree-evidence-cleanup` | preview | Deleting recognised rebuildable ignored files, such as `node_modules` and build output, when a finished task's disposable Git checkout is removed, and the `.manifest.json` beside the ignored files it still keeps. With `automatic-worktree-cleanup` on too, copies in `worktree-ignored-evidence` are purged by its sweep after **Keep removed leftovers**; ones from before this preview only after the operator approves the list. Also `ignoredEvidence` in `GET /api/worktrees`, `GET /api/worktrees/automatic-cleanup/ignored-evidence` and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`. Off, the routes answer 404, every ignored file moves to `worktree-ignored-evidence` as before and nothing there is purged | [Rebuildable files](worktrees-and-checks.md#rebuildable-files-preview), [When kept ignored files expire](worktrees-and-checks.md#when-kept-ignored-files-expire) |
| `automatic-worktree-cleanup` | default-on | The background sweep that runs after every task worktree retention pass and when a task ends, over finished task checkouts, pool slot leases, check worktrees and leftover folders and registrations; moving leftovers into the holding area and purging it after **Keep removed leftovers**; Settings > Worktrees > **Automatic cleanup** with **Run now** and **Restore**; `automaticCleanup` in `GET /api/worktrees`, `POST /api/worktrees/automatic-cleanup/run` and `POST /api/worktrees/automatic-cleanup/held/:id/restore`; the independent retention pause under **Task worktree retention**, the settings keys `worktrees.automaticCleanup.mode`, `.holdDays`, `.pauseRetention` and the read-only `.summary`; the inbox notice; retention's removal of a disposable checkout going to the holding area instead; and a running task whose session is provably gone being settled so retention can return its slot. Off, no sweep runs, the group, keys and routes are gone (404), retention removes checkouts as it always has, and held items stay restorable once it is on again. Not gated: the [checkout use rule](worktrees-and-checks.md#task-worktree-retention) that stopped ancestor folders holding every checkout | [Automatic worktree cleanup](worktrees-and-checks.md#automatic-worktree-cleanup) |
| `pull-request-writing` | default-on | Personal pull request writing instructions editor in Settings > Skills, `/api/skills/pull-request-writing`, and writing selection at publication. Off, new drafts use shipped instructions while keeping any saved personal copy intact | [Edit the Pull Request skill](skills-and-settings.md#edit-the-pull-request-skill) |
| `resident-loop-settings` | default-on | Exposes `residents.<profile-id>.loopSchedule` in `mission_settings` and applies saved schedule edits to running residents live. Off, schedule keys are hidden and running residents adopt edited hours on restart | [Resident loop settings](residents.md#resident-loop-settings) |
| `workflow-decision-recording` | default-on | Direct decision recording in the desktop run's Intent tab and its write endpoint. Off, the control is hidden and the endpoint answers 403 | [Workflow decisions](workflows.md#operator-decision-cutoff) |
| `workflow-mcp-authoring` | default-on | The `workflow_library` MCP tool's daemon route, `POST /mcp/workflow-library`: describing operations, reading workflows, published versions, Personas, Session Actions and Commands, dry-run validation of a draft, and direct writes to workflow drafts, Personas that nothing uses and custom Session Actions, each leaving a `workflow_library_write` session event. It also shows the workflow builder's non-blocking warnings in both validation rails and the read-only Repair resumption row in Workflow settings. Only the operator can change it. Off, every call from a signed session returns `flag_disabled` (403), the tool stays listed, and the builder shows neither addition | [Workflow authoring through MCP](workflows.md#workflow-authoring-through-mcp), [builder warnings](library-and-line.md#warnings-and-repair-resumption-in-the-workflow-builder) |
| `workflow-check-controls` | preview | Operator-managed binding defaults, compact MCP status and control-granted queue actions. Only the operator can change `featureFlags.workflow-check-controls` because this affects review coverage and check priority. | [Workflow check controls](workflows.md#workflow-check-controls-preview) |
| `workflow-inbox-stage-ledger` | preview | Stage progress, bounded failure evidence and scoped operator recovery in the workflow Inbox. Requires `workflow-inbox-cards`. The headless pane and conversation tool also require `headless-mode`. Older clients retain read-only access to the diagnosis and scoped offer. Running a scoped fix requires a client that supports its contract. Reduced-coverage disclosure remains available with the stage-ledger preview off. | [Workflow Inbox stage ledger](workflows.md#workflow-inbox-stage-ledger-preview) |
| `task-source-sync-review` | default-on | Adds the Sync review tab and bulk resolution for the selected Task source. With the flag off, individual review controls remain in the source editor and the batch route is unavailable. | [Keeping imported backlog tasks updated](dispatch-and-backlog.md#keeping-imported-backlog-tasks-updated) |
| `workflow-session-recovery` | default-on | A hidden note to the session that owns a blocked or spent workflow run, the `recoveryChoices` on `get_workflow_run`, and the withdrawal of the session's open question once the dashboard acts first. Off, no note is sent and no new field appears | [Recovery from a session](workflows.md#recovery-from-a-session) |
| `bug-fix-inspector` | preview | Built-in Bug Fix Inspector profile discovery and new launches | [Residents](residents.md#built-in-residents) |
| `inspector-review-recovery` | default-on | One operator grant per exhausted GitHub pull request. Off, the grant route answers 404 | [Inspector review allowance](inspector-and-shipping.md#recover-an-exhausted-review-allowance) |
| `ensemble-live-review` | default-on | The **Live** delivery mode for the Workflow handoff to a confirmed ensemble winner, in Ensemble dispatch and on external bindings. Off, Live is refused and Preview with Manual remains | [The Workflow handoff](ensembles.md#the-workflow-handoff) |
| `persona-repository-access` | default-on | The Persona editor's **Read-only repository access** control, saving and publishing a read grant, and dispatching a read-enabled reviewer against the captured checkout. Off, a read grant is refused and a read-enabled reviewer blocks before it can read the checkout; published grants and audit history stay readable | [Persona repository access](#persona-repository-access) |
| `headless-mode` | preview | Dispatch from a Claude Code terminal session | [Feature flags](#feature-flags) (above) |
| `one-press-shortcuts` | preview | One combination per Mission Control screen in Claude Code, and the right pane renamed Sessions | [One-press shortcuts](headless-mode.md#one-press-shortcuts-preview) |
| `github-kind-mapping-editor` | default-on | The **Advanced** GitHub label mapping editor in Settings > Task sources. Sources continue using their saved mappings when the editor is hidden. | [GitHub label mapping](dispatch-and-backlog.md#task-kind-from-a-github-label) |
| `task-shaping` | preview | `/api/shaping` and `/api/shaping/test`, the shaping engine, the Settings > Task shaping category, and the `shaping_config` event and snapshot field | [Task shaping](task-shaping.md) |
| `shaper-sign-in` | preview | Whether a remote shaper whose server carries the `auth` marker may be called, the sign-in routes (`/api/shaping/sign-in`, its callback and `/api/shaping/sign-out`), `signIns` in `GET /api/shaping`, and the `shaping_sign_ins` event and snapshot field. Together with `task-shaping` it also gates Setup's Sign-ins family and the sign-in lapse banner. While it is off such a shaper is `unavailable` and is not called; while it is on it is still `unavailable` until calls use the sign-in in a later release. The schema accepts the marker either way, so a marked shaper is always a known shaper | [A shaper that signs in](task-shaping.md#a-shaper-that-signs-in) |
| `guidance-matching` | preview | Setup's review of which shared guidance a repository matches: the `guidance_setup_read` and `guidance_setup_save` tools and their routes, and the evidence collector's Gather entry. Needs `task-shaping` and a selector whose manifest sets `guidanceMatching.enabled`; with either switch off the tools answer one plain sentence and nothing is read. Also cached dispatch, which sends the saved choices and evidence to the opted-in selector and keeps its answers in a local cache for up to 72 hours; with no readable checkout the selector is called without either and nothing is cached. Saved choices are not applied at launch while it is off, and `.agents/guidance-decisions.json` is kept either way | [Guidance matching](task-shaping.md#guidance-matching) |
| `resident-card-names` | default-on | The Resident name with call sign checkboxes in Settings > Display and the profile name they add to a resident's Board card beside its call sign. Off, the card shows the call sign alone and the stored styles are kept | [Residents](residents.md#finding-a-resident) |
| `workflow-persona-model-fallback` | default-on | Continue a workflow Persona review on Codex after Claude account usage exhaustion, including eligible blocked submissions | [Workflows](workflows.md) |
| `resident-model-fallback` | default-on | The fallback harness, model and effort in the resident profile editor, the launch-time move to the fallback when the primary harness is missing or signed out, and the mid-run move when the primary reports usage exhaustion. Off, a stored fallback is kept but ignored at launch and turn end; a run already on its fallback keeps its chip and still returns to its primary | [Residents](residents.md#model-fallback) |
| `voice` | default-on | Every voice route (`/api/voice/*` and `/voice/*`, listed in [Voice addressing](voice.md#routes)), the `voice_state`, `voice_roster`, and `voice_card` events, the `voice` and `voiceCards` reconnect snapshot fields, the speech model manager, the Settings > Voice category with its roster, the **Call sign** field under Dispatch > Advanced, the **Reference name** field on a resident profile, the Setup panel's Voice checks, and [voice practice](voice.md#voice-practice) (the speaking steps, tour rows and start route, with setup guidance and the stop route always available). A call sign or reference name already saved is kept while the flag is off, and the task and profile routes accept one either way, but it names an agent (in the inbox, cards, alerts, the Away digest and report authors) only while the flag is on | [Voice addressing](voice.md) |
| `voice-local-holds` | default-on | The macOS desktop sends dedicated Push-to-talk edges to its native listener over stdin. The daemon checks the completed hold against its current capture grant. | [Voice addressing](voice.md#direct-push-to-talk) |
| `voice-first-preview-hold` | default-on | The `firstPreviewVoicedMs` field of the Always-on listener directive, which makes the macOS listener hold a phrase's first live words, in the transcript overlay and a focused editor's dictation preview, until it holds 300 ms of voiced audio. Final decoding, routing, delivery, Push-to-talk and the overlay's expiry are unchanged. Turning it off or on is a live directive edit that keeps the open microphone | [Voice addressing](voice.md#first-preview-hold-preview) |
| `voice-prefix-recovery` | default-on | Looking for a call sign in the first five words of a capture, the **Who is this for?** question for a near miss, and the recipient picker for a Push-to-talk hold with no name. Off, only the opening word can name the recipient | [Prefix recovery](voice.md#prefix-recovery-preview) |
| `voice-card-fill` | default-on | Filling the focused inbox question or plan card from speech without a call sign, and "submit" for a focused plan. Off, an unnamed capture routes as before | [Card fill without a name](voice.md#card-fill-without-a-name-preview) |
| `voice-wake-word` | preview | The **Wake word** group in Settings > Voice > Listening, the two `mission_settings` keys, and the rule that Always-on speech does nothing until the wake word is heard, the waiting indicators and hints, and the refusal of new agent names that sound like the word. Its **Require a wake word** switch also starts off. Off, listening follows its ordinary rules and the saved word is kept. Needs `voice` | [Wake word](voice.md#wake-word-preview) |
| `voice-custom-words` | default-on | The **Custom words** group in Settings > Voice > Names & routing, and the replacements in dictation, routed messages, the live preview and the listener's vocabulary. Off, the group is hidden and nothing is replaced; a saved list is kept | [Custom words](voice.md#custom-words-preview) |
| `voice-spoken-replies` | default-on | Direct spoken answers and spoken inbox announcements, the speaker routes (`/api/voice/speakers`), the session toolbar's speaker menu, the resident editor's voice and the spoken-reply rows in Settings > Voice > Spoken replies. Needs `voice`. Nothing plays until a listener runs with a downloaded Mission Control voice and **Speak replies aloud** is on | [Spoken inbox announcements](voice.md#spoken-inbox-announcements-preview) |
| `voice-inbox-replies` | default-on | The inbox's **Replies** section, the stored written replies and their retention, and the **Replies in the inbox** group in Spoken replies. Needs `voice` and `voice-spoken-replies` | [Replies in the inbox](voice.md#replies-in-the-inbox-preview) |
| `voice-speaker-overlay` | default-on | The speaker pill below the title bar while a session or resident speaks, and its Speaker overlay and Live captions rows. Needs `voice` and `voice-spoken-replies` | [Speaker overlay](voice.md#speaker-overlay-preview) |
| `voice-answer-length` | default-on | The Brief, Detailed and Extended answer lengths, "in detail" for one message, and sentence-by-sentence playback that the talk key stops. Needs `voice` and `voice-spoken-replies` | [Spoken answer length](voice.md#spoken-answer-length-preview) |
| `editable-intent` | default-on | Session Intent tab, proposals and their completion holds, Foreman mismatch cards and change list, workflow adoption and task carry-over. An explicit off disables these features while keeping history and prior adoptions. | [Upgrade behavior](#editable-intent-on-upgrade), [The Intent tab](sessions.md#the-intent-tab) |
| `gemini-integration` | default-on | Exposes Gemini on Google's Antigravity CLI across Setup (`agy-cli` and `agy-auth` for the Antigravity CLI's install, version and sign-in, plus `agy-mcp-trust` under Agent extensions to allow `mcp(mission-control/*)` in `~/.gemini/antigravity-cli/settings.json`), Settings > Harnesses, Dispatch, Backlog, Schedules, Task Sources, and Ensembles, and allows launching new Gemini sessions on `agy acp --disable-telemetry`, its only runtime. On, it also offers Gemini as an Ensemble candidate and as a Resident harness (with agy's `mcp_config.json` servers in the Resident catalog), and delivers enabled skills to sessions, with optional global links in `~/.gemini/skills`. Nothing is registered machine-wide: each session receives Mission Control's MCP server at launch. Off, Gemini is hidden from new-selection controls, `agy-mcp-trust` is hidden and refused with 404, Gemini is refused at dispatch and refused when a Resident profile is saved or launched while stored choices remain retained and readable, and Mission Control's skill links are taken back out of `~/.gemini/skills` | [Configuration](configuration.md) |
| `repository-clone` | default-on | The clone routes (`/api/repos/clone/config`, `/api/repos/clone/resolve`, `/api/repos/clone`, `/api/repos/clones` and `/api/repos/clones/:id/cancel`), the `repoClone.directory` clone folder (its **Clone folder** row in Setup > Repositories, and its search entry), the first-run clone card, shown in Dispatch's Repo step and in Setup > Repositories and reached from the empty fleet, the Repo field's clone row with **Clone and dispatch** and **Clone and add to backlog**, Setup's one-click **Sign in with gh** on the `gh-auth` row, and the `repo_clone_changed` event. Off (a stored choice, since it is on by default), every route answers 404, nothing is cloned and each surface draws what it drew before: the empty-index and GitHub-name notes, the flat Repo list, the guide link on the `gh-auth` row. On, a repository is cloned by `owner/name` through your `gh` into the clone folder as a job that can be cancelled or retried, indexed, and trusted only as you choose; an agent or CLI caller may clone without trust only | [Clone repositories from GitHub](configuration.md#clone-repositories-from-github) |
| `foreman-workflow-auto-submit` | preview | The inbox **Stuck** row for a session whose bound Foreman Complete workflow has not started after finished work, with **Submit now** or **Accept intent and start workflow**, the same cause on the binding chip, one `stuck` alert per intent episode, Foreman's one continuation and automatic start after a countdown with **Hold** (under the **Auto-submit idle bound workflows** setting), and `GET /api/workflow-unstarted` and `POST /api/sessions/:id/workflow-unstarted/submit`, `/accept-and-start`, `/hold` and `/claim`. Off, no row, chip cause, continuation or automatic start happens and the routes answer 404. Not gated: the `workflow_auto_submit` column, and the `bindingPending` mark Foreman records on an artifact-only retire | [When a bound workflow has not started](workflows.md#when-a-bound-workflow-has-not-started) |
| `remote-control` | preview | Remote Control for running Claude sessions: the Agent SDK session header's **Remote Control** switch, its confirmation and band, the board card's **Remote** mark, the terminal session's **Send /remote-control**, `POST /api/sessions/:id/remote-control` and `/remote-control/terminal`, and re-enabling on every relaunch. For residents it also gates the profile editor's **Remote Control on while running** checkbox and its save confirmation, the enable as a resident run starts (and the replacement run's reattach on a restart), and the read-only `residents.remoteControl.onWhileRunning` setting key. Off, no control is drawn, both routes answer 404, a stored Remote Control is inert on relaunch, the checkbox is not drawn, the setting key is not offered, and a profile stored with it on launches its runs without Remote Control. Not gated: the four `sdk_sessions.remote_control_*` columns, and the `ResidentProfileRevision.remoteControl.onWhileRunning` profile field with its save checks (Claude Code residents only; only the dashboard may turn it on) | [Remote Control](sessions.md#remote-control), [resident Remote Control](residents.md#remote-control) |
| `code-block-copy` | default-on | The Copy button in the top-right corner of every fenced code block in the conversation, plans and reports. Files preview never draws it. Off, the blocks are exactly what they were | [UI](ui.md#copy-button-on-code-blocks) |
| `worktrees-split-view` | default-on | Splits **Settings > Worktrees** into Repositories, Cleanup and Settings tabs, with repository search and plain-language actions. What each action does is unchanged. Off, the page is the single scroll it was | [Simpler Worktrees settings](worktrees-and-checks.md#simpler-worktrees-settings) |
| `cost-dashboard` | preview | Gives **Settings > Cost** a Dashboard tab with what a merged pull request costs, insights, filters, breakdowns, reviews, pull requests and size settings, and moves the page's own settings to a second tab. Also gates **Open cost dashboard** in the Spend popover, cost per merged pull request over 7 days in place of today's figure in the Spend popover, the Ship log and the Line, the `/api/cost/` read routes, the `cost_report` MCP tool (`POST /mcp/cost/report`), and the `costDashboard.sizeBands` and `costDashboard.ignoredPaths` setting keys. Off, the page is what it was, the routes answer 404 and the tool says it is unavailable. Not gated: the cost summary tables and the refresher that fills them, so the history is there when it is switched on, and exported telemetry, which has its own consent | [Cost dashboard](sessions.md#cost-dashboard-preview) |
| `display-settings-hub` | default-on | Organizes **Settings > Display** into a six-card overview hub with drill-in sub-panels | [Layout (console or board in Settings)](ui.md#layout-console-or-board-in-settings) |
| `inbox-settings-hub` | default-on | Splits **Settings > Inbox** into an overview of cards that show current values and up to four pages. Setting keys, saved values, search and links are unchanged. Needs `focused-inbox`. Off, the page is the single scroll it was | [Focused Inbox](attention-and-alerts.md#focused-inbox) |
| `report-briefs` | default-on | The required `brief` on new sessions' `post_report`, and the Inbox cards and list rows that show it, or the text as written, in place of the extracted Caveats and References. Needs `focused-inbox`. Off, new sessions get the earlier tool and the cards draw the earlier preview. Not gated: storing a brief a running session still sends, and restating it in replies and follow-ups | [Report briefs](#report-briefs) |
| `reply-briefs` | default-on | The optional `brief` on new sessions' `spoken_reply`, and the Inbox Reply cards, conversation cards and list rows that show it. Also stops automatic summaries. Needs `focused-inbox`, and Replies filed in the inbox. Off, new sessions get the earlier tool and the cards draw the earlier preview. Not gated: storing a brief a running session still sends, and restating it in answers and follow-ups | [Reply briefs](#reply-briefs) |
| `work-streams` | default-on | Cross-repository work streams across `/api/work-streams`, SSE snapshots, Fleet rail and filters, Dispatch, Backlog, Schedules, Task sources, MCP tools and CLI. Off, memberships stay in SQLite and the fleet returns to undivided | [Work streams](work-streams.md) |
| `backlog-delete-close-source` | default-on | Optional upstream close/resolve choice when deleting a source-linked backlog task, and its close-on-delete routes. Off, backlog deletion stays local-only | [Close a source item when deleting a backlog task](dispatch-and-backlog.md#close-a-source-item-when-deleting-a-backlog-task) |
| `resident-standing-instructions` | default-on | The **Every Resident** standing instructions editor in Settings > Standing instructions, its routes, and delivery to new resident launches. Off, the editor is hidden and resident launches skip it | [Standing instructions](skills-and-settings.md#standing-instructions) |
| `workflows-v2` | preview, opt-in | Creating workflows that run on the V2 engine, copying V1 workflows to it, binding them to sessions, the `submit_work` tool on new sessions, V2's built-in workflows in lists, and **Default workflows** and **V2 next to V1** in Settings > Workflows. V1 stays the default until you choose V2 there. Off, all of these are refused or hidden, new tasks use V1, and runs that are already open go on to their end. V1 workflows are the same either way | [Workflows V2](workflows-v2.md) |
| `plugins` | preview, opt-in | **Settings > Plugins**, the `/api/plugins` routes, `POST /mcp/plugins` behind `mctl plugin add`, the `ui_plugins` event, the daily check for newer versions, the background service's `desktop-link-<port>.json`, plugin pages with their title-bar item, palette rows and `#/plugins` addresses, plugin boards and conversation windows with their pickers under **Settings > Display > Layout**, the changes a plugin makes, its background work and **Recent activity**. Off, all of it is gone, every route answers 404, an open plugin page closes and windows get an empty list. Copies, approvals and what plugins saved are kept, so turning it on again needs no new approval. Not gated: `mctl plugin check`, which reads a folder and nothing else | [Plugins](plugins.md) |
| `top-bar-workflows` | preview | The **in workflows** figure in the top bar, and its **Settings > Display > Top bar** checkbox. Off, both are gone. Not gated: the `activity` field on live run summaries, which nothing else reads | [How much is running](workflows.md#how-much-is-running) |

Before making the stage ledger default-on, compare the same command timeout and judge provider
error across the dashboard, registered pane and session tool. Inspect the redacted receipts,
round cost, omissions, and earned or carried coverage through publication. Read-only clients
can receive the ledger first. Offer scoped mutations only when the daemon's execution and
publication paths understand persisted exceptions. Preview-off stops new scoped offers while
the upgraded daemon drains accepted work. Follow the
[stage ledger rollback procedure](workflows.md#rolling-back-the-stage-ledger-preview) before
reverting to a binary that predates schema 183.

`test/feature-flags.test.ts` checks every shipped definition against the id rules.
`e2e/specs/feature-flags.spec.ts` covers the shipped rows, and
`e2e/specs/task-shaping-flag.spec.ts` is Task shaping's own browser assertion: its row appears,
a toggle reaches a second window without a reload, and the `/api/shaping` gate follows it.
`e2e/specs/inbox-display-name.spec.ts` checks the one naming rule: the inbox row, the review
modal header, the question card, an alert's title, and a resident's board colour.
`e2e/specs/markdown-questions.spec.ts` checks that a bulleted context renders as list items on the
review card, in the inbox and in the conversation, and that a path inside it still opens Files.
`e2e/specs/reports-inbox.spec.ts` checks agent reports: a report posted on the tool's channel
reaches the inbox and the to read figure, opening it changes no figure, Mark read clears it, a
replacement shows once with its note, and the session never turns amber.
`e2e/specs/inbox-split.spec.ts` checks the unified split inbox: one row per question and report,
the selected row's card in the pane, the next row opening after an answer and a Mark read, J,
the tabs, and the list and pane stacking below 800 px.
`e2e/specs/inbox-stuck.spec.ts` checks the Stuck section: a stalled session's row, its count in
**to answer**, Continue reaching the agent, Mark done opening the Complete dialog, the row leaving when the session works,
Dismiss holding across a reload, and a queue-only row without Mark done.
`e2e/specs/inbox-default-on.spec.ts` checks the inbox flags' shipped default: an untouched install
has the Inbox mark, <kbd>i</kbd> and Settings > Inbox with the Focused Inbox controls, Advanced lists
the five on (including Focused Inbox and Scout reports in Inbox), an off reaches a
second window without a reload, and an upgraded install keeps reports out of the inbox.
`test/inbox-flags-default-on.test.ts` and `test/workflow-flags-default-on.test.ts` check that an
untouched install resolves each of those flags, Focused Inbox and Scout reports on and an explicit
off resolves off, with or without Enable all. The e2e `daemon` fixture seeds an off for five inbox flags so older
specs keep the title bar they were written against; see [e2e/README.md](../e2e/README.md).
`e2e/specs/inbox-rules.spec.ts` checks the `inbox-title-bar` flag: a category turned off leaving the list and its counts, a Stuck row snoozed onto Snoozed, coming back on its own and through **Show now**, a Stuck rule dismissed for good, and a report dismissed with its replacements. `e2e/specs/inbox-title-bar.spec.ts` checks the Inbox mark, its figures and held state, the bubbles against the Board's columns, the <kbd>i</kbd> key and its stand-downs, focus on open and close, and every route into an ask.
`e2e/specs/task-shaping-settings.spec.ts` covers its Settings category, which follows the flag
in every open window.
`e2e/specs/reports-noise-controls.spec.ts` checks the report noise controls: guidance saved in
Settings > Reports is what the guidance route answers, a muted agent's row and to read count go
and its next report raises no notification, Unmute brings the row back, Mark all read clears what
was listed, and a notification raised before a mute still opens its report.
`e2e/specs/intent-tab-edit.spec.ts` checks the Advanced switch, live opt-out and re-enabling,
the Intent tab second by default,
an edit tagged **your click**, the session's **Intent notice**, a classifier amendment tagged
**no click** and reverted, and no tab with the flag off.
`e2e/specs/intent-proposal-card.spec.ts` checks a classifier `replace` in a Foreman-invited
session filing one card with the tab's pip at 1, a refused workflow submission, and an edited
Accept tagged **your click**. `e2e/specs/intent-proposal-card-markdown.spec.ts` checks that a
subagent hand-back files no card, and that the card in the title-bar Inbox renders your message's
Markdown with its raw HTML inert, scrolls a long message in its box, and previews and accepts an
edited box. `e2e/specs/intent-stop-asking.spec.ts` checks the card's checkbox,
the Intent tab's switch, and a later `replace` applied with no card and tagged **no click**.
`e2e/specs/intent-foreman-mismatch.spec.ts` checks the real Foreman worker filing one mismatch
card with its reason, its gaps rendered as Markdown and its draft, Keep sending the gaps with no second card for the episode,
and an edited Accept tagged **your click**.
`e2e/specs/intent-carry-over.spec.ts`
checks that a task's next conversation starts from the edited intent with a **Carried over**
History row and an Intent notice, and from its saved prompt with the flag off.
`e2e/specs/intent-changes-ledger.spec.ts` checks Settings > Foreman's **Intent changes** list: its
filter, a row's Diff, a revert from the list and **Open** landing on the session's Intent tab.
`e2e/specs/intent-run-adoption.spec.ts` checks an edit reaching a live run and its next round
running every judge again, and a change with no click shown behind on both tabs until
**Apply to this run**.
`e2e/specs/voice-flag-and-settings.spec.ts` checks the `voice` row, its Settings category and Setup
family, and the voice state reaching the mode line. `e2e/specs/voice-default-on.spec.ts` checks an
untouched install: the nine voice flags on under Advanced and Voice form fill off, Settings > Voice
reading **Not listening**, the spoken-reply settings, the speech model waiting for **Download**,
nothing downloaded, an explicit off that hides voice, and the voice What's new card. `e2e/specs/voice-call-sign.spec.ts` and
`e2e/specs/voice-reference-name.spec.ts` check that the Call sign and Reference name fields appear
with the flag and that the roster lists what they set.

A Settings category behind a flag declares it as `flag` in `SETTINGS_CATEGORIES`, and
`settingsCategoryAvailable(id, flags)` is its one gate for the rail, the page, settings search
and the palette.

## Persona repository access

The `persona-repository-access` flag is on by default. It enables the Persona editor control and
repository review dispatch. If an operator switches it off, a queued or retried read-enabled
reviewer that is dispatched blocks before it can access the checkout. Published grants
and audit history remain readable. Publish a new workflow version after granting or
removing read access. [Workflow instructions](workflows.md#give-a-persona-read-access-to-the-submitted-checkout)

## Managed session completion

**Managed session completion** (`managed-session-completion`) is on by default. It preserves
eligible work episodes across unexpected exits. The Board's Session history offers Resume or Complete.
It is no longer opt-in: an installation that never chose it gets it on upgrade, an explicit off
stays off. Enable all and Alpha updates no longer decide it; as for every flag under Advanced,
only Enable all's **Turn them on too** clears a stored off. A session that is already
running enrolls the next time the daemon observes it, with no restart, and an enrolled session
offers Complete in place of Kill. Turn it off under **Settings > Feature flags > Advanced**.
Residents are the exception: they ship nothing, so Mission Control reopens, relaunches or ends them itself
([after an unexpected exit](residents.md#after-an-unexpected-exit)) and never offers Resume or Complete. Session history lists a resident only while it owns a checkout.
The history API includes every recoverable episode and pending shutdown, plus the 50 most recent verified shutdowns.
The Board shows an episode while it can be resumed or completed, shutdown or launch confirmation is pending, a checkout still needs to be returned, or an unexpired recovery diff still needs to be restored. The column disappears when the last item resolves. A history read error stays visible while the Board retries.
The original conversation and directory grants, including directories attached when a standalone session gains a task, must still be verifiable before Resume.
History Resume uses the latest observed model and permission settings for the same conversation. If the source, task binding or directory grants change during preparation, retry Resume from history. A queued terminal rechecks the saved directory identities before starting the agent.
Live and history confirmations show the last PR state observed for that episode. A task completion inferred from an idle session remains provisional and can reopen when work resumes. Ending with verified delivery records Completed. If the runtime session, task binding or delivery disposition changes before confirmation reaches the daemon,
review the updated confirmation and submit it again. End without shipping leaves unresolved dependencies waiting. A stop or resume whose
outcome is uncertain remains pending. Turning the flag off preserves enrolled episodes.
Continue in terminal carries the same episode, its delivery status and its Complete action to the verified terminal successor. If an enrolled
session later gains a task, its attached checkouts still pass through the provider admission check.
Production checkout providers lack guarded recovery admission because none can prove write
exclusion on ordinary storage, so tasks with owned checkouts retain their existing completion and
retention behavior.
When an enrolled episode that owns a checkout ends, history shows each checkout's recovery
diff: waiting for shutdown, pending with a reason, saving, saved with its exact expiry, no
changes, or expired. **Restore** recreates the saved commits, staged changes and working files
in a separate checkout. Each checkout also shows its return: returned to its provider, or held
with the precise reason and a **Retry return** action. See
[recovery diffs](worktrees-and-checks.md#recovery-diffs-for-ended-managed-sessions) and
[guarded return](worktrees-and-checks.md#guarded-return-of-ended-managed-checkouts). Already
enrolled episodes keep their return obligations, and those obligations keep being processed, after
the flag is turned off.

When discovery reports a recorded runtime PID as a zombie, the process has exited.
History can verify its departure while its parent still has to reap it. A verified host reboot also
proves a tracked SDK child has exited, even if its saved record lacked a start time and another
process now occupies that PID. If a task-bound
terminal was enrolled with a PID but no start time, a complete process inventory that
no longer contains that PID also allows Resume or shutdown. A live process at the
recorded PID keeps recovery pending when the original start time is unknown.

After a daemon crash, a surviving Claude or Codex SDK child keeps history Resume and
shutdown pending until the child exits. For an older session with no recorded child identity
or close receipt, Resume and Retry shutdown check the host process inventory. The daemon
can confirm departure on the same boot while unrelated services keep running. On macOS it
checks the kernel's original parent identity. On Linux it checks possible adoptive parents
and direct systemd service launches. For an orphan under PID 1, recovery requires independent launch evidence even when its POSIX session differs. It can use a retained kernel syscall audit record in the local
system journal. The record must identify that same process lifetime under PID 1 while the
former daemon was still writing SDK state. A recorded launch by another SDK driver can also
identify an unrelated process. An incomplete inventory or a survivor whose origin is
still ambiguous keeps the episode pending. A verified host reboot also proves departure.

When a complete inventory finds a possible child, history reports its PID and observed
start time. If the service owner identifies the process as theirs and independent launch
records are unavailable, they can wait until the new daemon has finished startup and the next wall-clock second has begun, start a replacement, check that the replacement is serving, and retire the old
process. Retry **Resume** or **Retry shutdown** in history. A fresh, complete inventory
must verify that every ambiguous older lifetime has exited. The replacement can keep
serving throughout verification. The service owner controls the rollover.

### Recovering with a Linux launcher's fork record

An administrator can identify a surviving service that shares the former daemon's POSIX
session when its launcher has exited and PID 1 has adopted the survivor. For a survivor adopted by a subreaper, use the service rollover described above. Use an independent launch
record that identifies the child's PID and kernel birth and the PID that actually forked
it. A current process listing shows the adoptive parent and cannot establish the fork.
The service can stay running throughout recovery.

After checking the launcher's record, the administrator can publish a root-owned regular
file at `/run/mission-control-fork-origins/<child-pid>.json`. Create the root-owned
directory with mode 0755 and publish the readable file by rename with mode 0644.
Use the PID namespace in which the daemon reads the process table. For example, a
launcher that recorded child 4122, parent 4107 and kernel start tick 812340 would supply:

```json
{"pid":4122,"parentPid":4107,"namespace":"pid:[4026531836]","birth":"b363fd5e-a892-460e-ad7b-c23e9dd3dd93/812340","source":"jobs supervisor launch event 337"}
```

`birth` combines the kernel boot ID and field 22 of the child's procfs stat record.
`namespace` is the link value of `/proc/self/ns/pid` from the observation.
`parentPid` is the original launcher's own `getpid()` at fork, in its own PID namespace,
which the daemon can compare with the PID the retired lock holder recorded for itself.
`source` identifies the administrator-verified fork evidence.
Retry **Resume** or **Retry shutdown** in history. The daemon
rechecks the live birth and every other possible child. When no independent evidence
identifies a survivor, the episode continues waiting for verified departure.

`storage-ledger` is a default-on flag controlled by the operator and readable by sessions
(turn it off under **Settings > Feature flags > Advanced**).
Off, Storage measures on the existing schedule and writes a history row for each
walk. On restart with the flag enabled, Storage restores the saved sizes and
uses the previous daemon's final scheduling handoff. Without a handoff, an
existing installation waits six hours from startup. See [Storage](storage.md).
Coverage lives in the storage ledger and usage unit tests and the Storage browser spec.

## Focused Inbox

[Focused Inbox](attention-and-alerts.md#focused-inbox) (`focused-inbox`) is on by default.
Switch it off under **Settings > Feature flags > Advanced**. Only the operator can toggle it
because having it on appends writing-style guidance to new sessions' `post_report` tool
description. Turning it off restores legacy request markers and legacy Report substitution for new
work (while the shared `spoken_reply` tool description and `covers` field guidance stay updated),
fences in-flight held-playback callbacks, and clears persisted held proofs without deleting
existing filed Replies, held audio lines, or saved preferences.

Turning **Focused Inbox** off immediately stops automatic summary scheduling, aborts queued and
in-flight summary jobs, clears derived AI summaries across all windows, hides `inbox-summary`
from Models and `PUT /api/llm/config`, and restores the prior Inbox presentation, Settings > Inbox
layout, and new-session Report guidance without erasing saved `ui.inbox.writtenDetail`,
`ui.inbox.automaticSummaries`, category, Reply filing, retention, mute, or custom guidance
preferences. Re-enabling **Focused Inbox** starts a fresh activation epoch so pre-disable Replies
are never sent retroactively. See
[Agent reports](sessions.md#agent-reports) for when Report guidance changes take effect for MCP
sessions.

## Report briefs

[Report briefs](attention-and-alerts.md#focused-inbox) (`report-briefs`) is on by default. Switch
it off under **Settings > Feature flags > Advanced**. It needs **Focused Inbox**. Only the operator
can toggle it, because it changes what new sessions must send with a report.

The dashboard follows the switch at once, in both directions. The `post_report` tool does not: a
session reads whether to ask for a brief as it starts, so running sessions keep the tool they have.
Until they are replaced, their reports arrive without a brief and are shown as written. Turning the
flag off deletes nothing, and a brief that was posted is drawn again if you turn it back on.

`e2e/specs/report-briefs.spec.ts` covers the cards, the list rows, the settings text and turning
the flag off live; `test/report-briefs.test.ts` covers the limits, storage and the tool.

## Reply briefs

[Reply briefs](attention-and-alerts.md#focused-inbox) (`reply-briefs`) is on by default. Switch it
off under **Settings > Feature flags > Advanced**. It needs **Focused Inbox**. Only the operator
can toggle it, because it changes what new sessions are asked to send with a reply. It does not
depend on **Report briefs**, and either can be on alone.

The dashboard follows the switch at once, in both directions. The `spoken_reply` tool does not: a
session reads whether to ask for a brief as it starts, so running sessions keep the tool they have
and their Replies show as written. Turning the flag off deletes nothing, and a stored brief is
drawn again if you turn it back on before the Reply expires.

Automatic summaries stop while it is on, and finished ones are cleared. Your **Automatic Inbox
summaries** choice is kept. Turning the flag off starts a fresh activation epoch, so Replies
filed while it was on are never sent to be summarized.

`e2e/specs/reply-briefs.spec.ts` covers the cards, the list rows, the settings text and turning the
flag off live; `test/reply-briefs.test.ts` covers the limits, storage, the tool and what each
card leaves out.
