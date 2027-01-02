# Session settings coverage inventory

This inventory tracks coverage for [Session access to Mission Control settings](plans/session-settings-mcp/plan.md).
The first table uses control IDs from `ALL_SETTINGS_CONTROLS`, including build-hidden categories. Generated
families use their existing registry as the row source. The second table covers additional controls and leaves
without individual search entries. An owner may back several anchors, and an anchor may cover several leaves.

Repository Index and Task Sources list saves require the revision returned with the list the client edited.
A client opening a view after a daemon restart must fetch a fresh revision before saving. The daemon
rejects missing or stale revisions before replacing a list so a dashboard or script cannot overwrite a
newer session edit.

The inventory distinguishes live preferences, authority-bearing controls, actions and derived state.
Backup classification describes snapshot behavior independently of session access. Conditional rows
follow the dashboard's feature and build gates.

## Indexed controls

| Search control ID | Phase | Disposition | Owner and leaves |
| --- | --- | --- | --- |
| `layout` | 2 | Read/write | UI config `layout` |
| `line-density` | 2 | Read/write | UI config `ui.lineDensity` and `ui.lineHidden`. Editing density preserves the disabled state. |
| `board-grouping` | 2 | Read/write | UI config `groupBoardByRepo` |
| `board-sidebar` | 2 | Read/write | UI config `boardSidebarAllSessions` under the layout anchor |
| `resident-placement` | 2 | Read/write | UI config `residentPlacement` |
| `blocked-placement` | 2 | Read/write | UI config `blockedPlacement` |
| `conversation-view` | 2 | Read/write | UI config `conversationView` |
| `skin` | 1 | Read/write | UI config `ui.skin`, shipped skin IDs |
| `format-messages` | 2 | Read/write | UI config `richText` |
| `board-card` | 2 | Read/write | UI config `hiddenDisplayItems` per `DISPLAY_ITEMS` entry, plus `taskKindCard`, `backgroundAgentsStyle`, `callSignCardStyle` (offered while the `voice` flag is on) and `residentCardNameStyles`. A hidden-item value of true hides it. The seed marker is derived. |
| `pause-controls` | 2 | Read/write | UI config `pauseCardControls` and `pauseConsoleControls` per shown action. Pause itself is operational. |
| `topbar` | 2 | Read/write | UI config `hiddenTopbarItems` and `compactTopbarItems` per configurable item. A hidden-item value of true hides it. The `achievements` item is offered while the `achievements` flag is on. |
| `conversation-header` | 2 | Read/write | UI config `hiddenDisplayItems` conversation group (`detailPath`, `detailBranch`, `detailMode`) and `taskKindHeader` |
| `working-indicator` | 2 | Read/write | UI config `hiddenDisplayItems` working-harness conversation and card marks |
| `guided-dispatch` | 2 | Read/write | UI config `guidedDispatch` |
| `headless-idle-band` | 2 | Read/write | UI config `idleBandHidden`; `mission_settings` key `ui.idleBandHidden` |
| `keyboard-*` | 2 | Read/write | One UI config `keybindings` chord per `ACTIONS` entry. Reset one chord uses the same owner. |
| `headless-shortcut-sessions` | 3 | Read only | Headless mode's Sessions shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `headless-shortcut-inbox` | 3 | Read only | Headless mode's Inbox shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `headless-shortcut-launcher` | 3 | Read only | Headless mode's Launcher shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `headless-shortcut-workflows` | 3 | Read only | Headless mode's Workflows shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `headless-shortcut-retro` | 3 | Read only | Headless mode's Retro shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `headless-shortcut-jump` | 3 | Read only | Headless mode's Jump to shortcut in Claude Code's `keybindings.json`, the only place it is stored. A session can find and get it; change it in Settings > Keyboard, which confirms the keys that cost something. |
| `setup-tours` | 3 | Actions | Browse and start guided tours in the current dashboard. The tab has no saved value. |
| `operator-name` | 3 | Protected | `ui.operatorName` is personal text included in conversation-mode guidance. See [Your name in the README](../README.md#your-name) for editing instructions. The prompt acknowledgement is operational state. |
| `setup-checks` | 3 | Status and actions | Setup gathers executable and integration readiness. Recheck, install, repair and onboarding change machine state on operator intent. |
| `multiplexer-terminal` | 2 | Read/write | `terminals.multiplexerTerminal` per multiplexer that uses an external terminal app, with platform-specific choices |
| `external-sessions` | 2 | Read/write | Terminals config `externalSessions` |
| `agent-environment-names` | 3 | Protected | The operator selects which workstation variables future sessions receive. |
| `auto-mode` | 3 | Protected | Harness config `autoModeOnDispatch` changes the default approval mode |
| `harness-*` | 2 | Read/write | One per `AGENT_TYPES`. Harness config `defaultModel`, `defaultEffort`, `sessionRuntime`, `terminalBackend` per agent. Provider/model availability and setup link are read-only. |
| `feature-flags-enable-all` | 3 | Protected | Feature flag master and clear-disabled-overrides intents can re-enable protected features |
| `feature-flag-*` | 3 | Read/write or protected | Each flag declares its session policy at its registry entry. Ordinary flags use individual intents. Flags that grant authority or affect workstation capture require the operator. |
| `task-kind-workflow-defaults` | 3 | Read/write | One effective after-work workflow per launchable task kind. Choose the built-in default, None, or an active published workflow. Execution still requires the existing grants. |
| `task-shaping-verify` | 3 | Status and actions | Derived from the shaping config, the sign-in list and the tasks. Sign in, Run all (dry runs on operator intent, results kept in the window only) and Open act through their own owners. |
| `task-shaping-shapers` | 3 | Protected configuration | Shaping owner. Order, enablement, choices, name, kind, endpoint or command, arguments and credential references determine what executes on dispatch. |
| `task-shaping-import` | 3 | Operational | Shaping owner imports executable manifests and dry-runs registered shapers on operator intent |
| `task-shaping-identity` | 3 | Protected | Shaping caller identity controls attribution to external services |
| `task-shaping-limits` | 3 | Read/write | Shaping settings intent for `timeoutMs`, `deadlineMs`, `maxBytes` and `totalBytes`. |
| `voice-mode` | 3 | Status and actions | Voice runtime readiness, mute and push-to-talk. Capture and setup have operator/device authority. |
| `voice-roster` | 3 | Status | Voice address roster derived from residents and session call signs |
| `voice-confirmation` | 3 | Read/write | `ui.voice.confirmation` uses the same placement owner as the dashboard. |
| `voice-placement-countdown` | 3 | Read/write | `ui.voice.placements.countdown` reads and writes the saved placement preference for send countdowns and receipts when `voice` and `voice-surface-placement` are both enabled. |
| `voice-placement-notices` | 3 | Read/write | `ui.voice.placements.notices` reads and writes the saved placement preference for errors and small notices when `voice` and `voice-surface-placement` are both enabled. |
| `voice-placement-picker` | 3 | Read/write | `ui.voice.placements.picker` reads and writes the saved placement preference for recipient pickers and larger cards when `voice` and `voice-surface-placement` are both enabled. |
| `voice-indicators` | 3 | Read/write | `ui.voice.indicators` exposes one selection intent per registered indicator. |
| `voice-heard` | 3 | Protected status | Voice's heard text, in memory and in the heard log, may be private |
| `voice-input-device` | 3 | Read/write | `voice.inputDevice` selects the built-in, system or currently reported input device. |
| `voice-hotkey` | 3 | Protected | Desktop shortcut reservation and verification establish the operator's intended chord. |
| `voice-auto-mute` | 3 | Read/write | `voice.autoMuteDuringCalls` can enable call auto-mute. Disabling it requires the operator because that can resume microphone capture. |
| `voice-conversation-routing` | 3 | Protected | Only the operator can consent to guest questions and additional model usage on this machine. |
| `voice-listening-mode` | 3 | Protected | Switching between automatic and held microphone capture changes when the workstation listens. |
| `voice-capture-duration` | 3 | Read/write | `voice.captureSeconds` sets the macOS message duration limit. |
| `voice-end-of-speech` | 3 | Read/write | `voice.endOfSpeechMs` updates automatic capture timing. |
| `voice-separator` | 3 | Read/write | `voice.separatorWord` sets the standalone word that splits an Always-on capture into separate messages. |
| `voice-wake-word-required` | 3 | Read/write | `voice.wakeWordRequired` makes Always-on listening ignore speech without the wake word. Available while the `voice-wake-word` flag is on. |
| `voice-wake-word` | 3 | Read/write | `voice.wakeWord` sets the wake word. A word that sounds like a command, the separator word or an agent's name is refused with the reason. Available while the `voice-wake-word` flag is on. |
| `voice-cancel-window` | 3 | Read/write | `voice.cancelWindow.enabled` and `voice.cancelWindow.seconds` update delivery timing. |
| `voice-when-unsure` | 3 | Read/write | `voice.whenUnsure` selects routing behavior when confidence is low. |
| `voice-spoken-replies` | 3 | Read/write and actions | `voice.speech.voice` stores the choice and `voice.speech.playback` turns spoken output on or off. All `voice.spokenReplies.*` settings except `voice.spokenReplies.muteDuringCalls` are available only while the `voice-spoken-replies` flag is on (the default); muting gates every spoken line, so it is always available. `voice.spokenReplies.directAnswers` enables final answers, `voice.spokenReplies.scope` selects explicit requests or addressed speech, and `voice.spokenReplies.intent` selects questions or invitations. `voice.spokenReplies.inboxQuestions` and `voice.spokenReplies.reports` choose which inbox items are announced. `voice.spokenReplies.privateAnnouncements` can be turned on. Turning it off requires the operator because titles can then be heard nearby. `voice.spokenReplies.sayCallSign` starts every spoken line with the speaker's call sign and can be turned on or off, since it names the speaker and never an item's contents. `voice.spokenReplies.muteDuringCalls` (Mute spoken replies during calls) decides whether a detected call silences every spoken line or lets them play. A session can turn it on. Turning it off requires the operator, because replies then play through the speakers and may be heard on the call. `voice.spokenReplies.holdDuringCalls` (Hold muted replies for after the call) keeps the lines a call mutes to play after it, and is never on while muting is off. A session can turn it off. Turning it on requires the operator, because held lines are the one place spoken words are stored. With `voice-speaker-overlay` also on, sessions can read and turn off `voice.spokenReplies.speakerOverlay` and `voice.spokenReplies.liveCaptions`. Only the operator can turn either on under Settings > Voice > Spoken replies > Names & captions because either can expose speech on screen. Sample playback and the model download are operator actions. `voice.spokenReplies.replyFiling`, `voice.spokenReplies.replyScope` and `voice.spokenReplies.replyRetentionDays` are available only while the `voice-inbox-replies` flag is also on. A session can find and read them; only the operator can change them, because they decide what operator reply text is stored and how long it is kept. `voice.spokenReplies.answerLength` (`brief`, `detailed` or `extended`) is available only while the `voice-answer-length` flag is also on, and a session can read and change it: it stores nothing and only shapes how much of an answer is spoken. |
| `voice-focus-bring-forward` | 3 | Read/write | `voice.focusBringsForward` lets a voice focus ("focus Steve", "switch to Steve", "swap to Steve") bring Mission Control forward over another app. Off by default: the conversation is prepared behind it and a notice says to switch. |
| `voice-focus-spoken` | 3 | Read/write | `voice.focusSpoken` speaks one short line after a voice focus, in Mission Control's voice, while Speak replies aloud is on. On by default. |
| `voice-plan-forms` | 3 | Read/write | `voice.planFormsByVoice` controls form filling. Submission still requires a separate operator gesture. |
| `voice-speech-speed` | 3 | Read/write | `voice.speech.speedIncrease` adjusts [Speech speed](voice.md#speech-speed) for Mission Control voices. |
| `voice-heard-log` | 3 | Read/write and action | `voice.heardLog` keeps the text of what voice heard for seven days. A session can turn it off. Turning it on requires the operator because it keeps ambient speech. Clear log is an operator action in Settings > Voice. |
| `voice-custom-words` | 3 | Read/write | `voice.customWords` is a versioned replacement of the whole custom word list: each entry's `word`, up to five `heardAs` forms and a `boost` of `gentle`, `normal` or `strong`. Defaults to `Sidekick` (heard as `Side Kick`, boost `strong`). Available while the `voice` and `voice-custom-words` flags are on. A write states the voice config revision it replaces. |
| `grill-first-defaults` | 2 | Read/write | `skills.grillFirstKinds`, a versioned replacement of the task-kind list |
| `worktree-policy` | 2 | Read/write | `worktrees.enabled`, `worktrees.taskRetentionDays`, `worktrees.recoveryDiffRetentionDays` and `worktrees.maxSlots`. Existing repository records expose their enabled and slot-cap leaves under a stable hashed repository key. |
| `worktree-automatic-cleanup` | 3 | Read/write and read-only status | `worktrees.automaticCleanup.mode` (`on`, `dry-run` or `off`) and `worktrees.automaticCleanup.holdDays` (1-30). `worktrees.automaticCleanup.summary` returns the last sweep and the last 24 hours without paths. Run now and Restore are operator actions in Settings > Worktrees. Available while the `automatic-worktree-cleanup` flag is on. |
| `task-worktree-retention-pause` | 3 | Read/write | `worktrees.automaticCleanup.pauseRetention` holds automatic task worktree retention returns independently of sweep mode. Available while the `automatic-worktree-cleanup` flag is on. |
| `native-worktree-pools` | 3 | Status and actions | Worktree manager leases, adopted directories and pool operations. Cache preferences are under Storage |
| `repository-index-directories` | 3 | Read/write | `repoIndex.directories` is a versioned replacement through the index owner. A launch environment override takes precedence. |
| `repository-index-add` | 3 | Read/write | Add, remove or restore roots with a versioned edit of `repoIndex.directories`. Rescanning is an action. |
| `repository-clone-folder` | 3 | Protected | `repoClone.directory` is where clones from GitHub land. It decides which folder an operator clone may be trusted into, so only the operator changes it: through `PUT /api/repos/clone/config`, and in Settings > Setup > Repositories, where its **Clone folder** row is drawn unless cloning is switched off; Settings search finds the control on the same condition. |
| `repository-index-rescan` | 3 | Operational | Refresh the repository scan without mutating preferences |
| `skills-enabled` | 3 | Read/write | `skills.enabled` reconciles the shipped skill links through the skill owner. |
| `skills-global-install` | 3 | Protected | `skills.globalInstall` is offered while the `session-scoped-skills` flag is on, as it is by default. It writes the skill set into every harness's global skills folder, which reaches sessions Mission Control didn't start, so only the operator changes it in Settings > Skills. |
| `skills-plan-storage` | 3 | Read/write | `skills.planStorage` sets storage for new plans. Existing plans retain pinned storage. |
| `skills-plan-html` | 2 | Read/write | Skills config `commitPlanHtml` |
| `skills-catalog` | 3 | Read/write | One boolean per shipped catalog entry using the link reconciler. The stored default supplies legacy inheritance. Reload is an action. |
| `skills-always-draft-pr` | 2 | Read/write | Skills config `alwaysDraftPr` |
| `skills-pull-request-writing` | 2 | Protected | `skills.pullRequestSkillMarkdown` is offered while the `pull-request-writing` flag is on. Only the operator edits it in Settings > Skills so an author session cannot change the writing requirements for its own review. |
| `standing-instructions-default` | 3 | Protected | Standing-instructions owner, operator-authored instructions injected into launches |
| `standing-instructions-residents` | 3 | Protected | `instructions.standing.residents`, operator-authored text injected into future resident launches while the preview is enabled |
| `standing-instructions-repositories` | 3 | Protected | Standing-instructions owner, repository-scoped launch instructions and removal |
| `reports-guidance` | 2 | Protected | Free-form report guidance supplies tool instructions to future sessions across repositories. Edit it in Settings > Reports. |
| `reports-muted` | 3 | Protected | ReportManager's per-author mute and unmute routes require the operator. |
| `inbox-written-detail` | 3 | Protected | UI config `ui.inbox.writtenDetail` (`concise` or `detailed`), offered while the `focused-inbox` flag is on. Sessions can find and read it; only the operator can change it in Settings > Inbox because it changes Report writing guidance for future sessions. |
| `inbox-automatic-summaries` | 3 | Protected | UI config `ui.inbox.automaticSummaries` (`true` by default while `focused-inbox` is on, with operator opt-out). Sessions can find and read it; only the operator can change it in Settings > Inbox because enabling it releases eligible written Reply text to the verified original provider and can incur model usage. |
| `inbox-sessionControl` | 2 | Read/write | UI config `inbox.categories.sessionControl`, offered while the `inbox-title-bar` flag is on |
| `inbox-parkedMenus` | 2 | Read/write | UI config `inbox.categories.parkedMenus`, offered while the `inbox-title-bar` flag is on |
| `inbox-ensembleGates` | 2 | Read/write | UI config `inbox.categories.ensembleGates`, offered while the `inbox-title-bar` flag is on |
| `inbox-pipelines` | 2 | Read/write | UI config `inbox.categories.pipelines`, offered while the `inbox-title-bar` flag is on |
| `inbox-stuck` | 2 | Read/write | UI config `inbox.categories.stuck`, offered while the `inbox-title-bar` flag is on |
| `inbox-waitingOnYou` | 2 | Read/write | UI config `inbox.categories.waitingOnYou`, offered while the `inbox-title-bar` flag is on |
| `inbox-worktreeCleanup` | 2 | Read/write | UI config `inbox.categories.worktreeCleanup`, offered while the `inbox-title-bar` flag is on; drawn and searchable only while the `automatic-worktree-cleanup` flag is on |
| `inbox-systemAlerts` | 2 | Read/write | UI config `inbox.categories.systemAlerts`, offered while the `inbox-title-bar` flag is on; drawn and searchable only while the `system-notifications` flag is on |
| `inbox-replies` | 2 | Read/write | UI config `inbox.categories.replies`, offered while the `inbox-title-bar` flag is on; drawn and searchable only while the `voice-inbox-replies` flag is on |
| `inbox-reports` | 2 | Read/write | UI config `inbox.categories.reports`, offered while the `inbox-title-bar` flag is on |
| `achievements-show` | 2 | Read/write | UI config `ui.achievementsEnabled`, the Achievements off switch, offered while the `achievements` flag is on. Off hides every achievements surface; tracking continues. Operational, so no settings backup carries it. |
| `achievements-chime` | 2 | Read/write | UI config `ui.achievementsChime`, the unlock chime, offered while the `achievements` flag is on. Operational, so no settings backup carries it. |
| `cost-track` | 3 | Protected | Cost owner `enabled` affects external export and user-local Claude settings |
| `cost-interval` | 3 | Read/write | `cost.exportIntervalMs` reconciles the Claude settings file through the cost owner. |
| `cost-view` | 2 | Read/write | Cost config `view` |
| `cost-size-bands` | 2 | Read/write | `costDashboard.sizeBands`, one versioned replacement. Offered while `cost-dashboard` is on |
| `cost-ignored-paths` | 2 | Read/write | `costDashboard.ignoredPaths`, one versioned list replacement that has pull request lines counted again. Offered while `cost-dashboard` is on |
| `telemetry-collect` | 3 | Protected | Telemetry collection consent, including any dependent destinations |
| `telemetry-user` | 3 | Protected | Telemetry export consent, endpoint, headers and credential configuration. Values may be secret. |
| `telemetry-product` | 3 | Protected | Product analytics consent and destination |
| `telemetry-identity` | 3 | Protected | Installation identity display and rotation affect privacy |
| `storage-overview` | 3 | Status | Storage service usage totals and category details |
| `database-backups` | 2 | Read/write | Backup owner `scheduledCount`, `preMigrationCount`, `intervalHours`, `scheduledMaxAgeDays`, `preMigrationMaxAgeDays`, `maxTotalBytes`. Any edit that would delete a copy requires dashboard confirmation. Backup jobs and status are operational. |
| `storage-pool-caches` | 2 | Read/write | Storage limits `poolIdleBudgetBytes`, `poolKeepWarm`. Per-pool reclaim remains operational |
| `storage-cleanup` | 3 | Operational | Preview or remove idle caches with storage cleanup owner |
| `storage-limits` | 2 | Read/write | Storage limits `limitBytes`, `warnAtPercent`, `freeFloorBytes`, `fleetBanner`, `desktopNotification` |
| `storage-problems` | 3 | Status | Storage health and diagnostics |
| `restore-settings` | 3 | Protected action | Settings backup service checks a preview digest and restores multiple owners after operator confirmation |
| `foreman-tier` | 3 | Read/write | `foreman.triage` chooses the cheap tier. Standing instructions and unattended action authority are protected. |
| `foreman-skip-scout-wrapup` | 2 | Protected | Clearing `skipScoutWrapup` expands the tasks eligible for automatic shipping. |
| `foreman-skip-review-artifact-wrapup` | 2 | Protected | Clearing `skipReviewArtifactWrapup` expands the tasks eligible for automatic shipping. |
| `foreman-ship-recovery-minutes` | 2 | Read/write | Foreman config `shipRecoveryMinutes` |
| `foreman-auto-submit-unstarted-workflows` | 2 | Protected | Foreman config `autoSubmitUnstartedWorkflows` lets Foreman start a bound workflow without a click, an unattended action. Read only under the `foreman-workflow-auto-submit` preview. |
| `foreman-episodes` | 3 | Status | Foreman decision history |
| `foreman-intent-changes` | 3 | Status | Intent changes applied without the operator's click, behind the `editable-intent` flag. Revert goes through the session's intent edit route |
| `workflow-live-delivery` | 3 | Protected | Workflow policy `liveEnabled` requires operator arming |
| `workflow-default-engine` | 2 | Read/write | Workflow policy `useV2ByDefault`, stored only once chosen. Refused as `true` while `workflows-v2` is off, and without effect then. The flag itself is operator only |
| `workflow-v2-next-to-v1` | 3 | Status | Run history of both workflow engines, shown while `workflows-v2` is on |
| `workflow-judge-passes` | 2 | Read/write | Workflow policy `skipPassedJudges` |
| `workflow-check-concurrency` | 2 | Read/write | Workflow policy `checkConcurrency` (1 to 16, default 2). It applies to a running daemon within a second and never stops a check already running. |
| `workflow-allowlist` | 3 | Protected | Workflow policy `repoAllowlist` grants execution |
| `workflow-auto-trust` | 3 | Protected | Workflow policy `autoTrustRepos` grants execution in every repository a Claude Code home session starts in |
| `workflow-test-evidence` | 3 | Status | Workflow test proof readiness, no preference |
| `workflow-checks` | 3 | Protected | Workflow policy `checksEnabled` grants branch-authored execution, with operator arming and effective trust |
| `workflow-check-commands` | 3 | Protected | Workflow command definitions in Library affect executable argv and share the workflow trust boundary |
| `workflow-retention` | 3 | Read/write with confirmation boundary | `rawEvidenceDays`, `completedRunDays` and `maxCompletedRuns` can be extended. Shortening requires dashboard confirmation. |
| `workflow-health` | 3 | Status | Workflow delivery health and failure views |
| `task-sources` | 3 | Read/write and protected | Existing source label, interval, refresh, batch cap, task kind, agent, priority, labels and provider search/mapping fields are editable. The operator controls enablement, repository, credentials, automatic dispatch and write-back. GitHub filter and Jira query changes require operator action while write-back is configured because they can select issues outside its approved scope. |
| `conductor-repos` | 3 | Protected | Pipelines `repos` commissioning policy and repository paths, withheld by this build |
| `conductor-overview` | 3 | Status and actions | Commissioning and runs, withheld by this build |
| `conductor-detection` | 3 | Status | Engine environment and availability, withheld by this build |
| `conductor-enabled` | 3 | Protected | Activates observation of commissioned repositories. Withheld by this build. |
| `conductor-launch-runtime` | 3 | Read/write | `pipelines.launchRuntime` and the dashboard’s runtime PATCH share a field-scoped owner that applies pipeline reconciliation while preserving saved observation and Foreman consent. |
| `conductor-foreman-triage` | 3 | Protected | Grants automated intervention in the external engine. Withheld by this build. |
| `task-kind-defaults` | 2 | Read/write | Harnesses `kindDefaults` agent, model and effort per task kind |
| `llm-jobs` | 2 | Read/write | LLM `runner`, per-job `models`, `runners`, `efforts` (including `models.voice-routing` while `voice` is on, with thinking fixed off), and Claude/Codex/Gemini transport choices with the existing model and transport validation. `geminiTransport` is available only while `gemini-integration` is on |
| `foreman-models` | 2 | Read/write | Foreman provider/model/effort for triage, review, verify and backlog, including runner inheritance |
| `review-model` | 2 | Read/write | Inspector `runner`, `model` and `effort` |
| `inspector-enabled` | 3 | Read/write or protected | `inspector.enabled` uses Inspector reconciliation when configured for private operation. Live posting requires the operator. |
| `inspector-mode` | 3 | Protected | Inspector `mode` can authorize live GitHub posting |
| `shipping-lifecycle` | 2 | Read/write | Shipping `closeSessionAfterMerge` defaults off |
| `yolo` | 3 | Protected | Shipping `autoMerge` authorizes GitHub merges for allowed repos |
| `soak` | 2 | Read/write | Shipping `soakMinutes` |
| `merge-method` | 2 | Read/write | Shipping `method` |
| `stacked-pull-requests` | 2 | Read/write | Shipping `stacking` and `maxStackDepth` |
| `session-settings-access` | 1 | Protected | Installation consent `sessionSettings.access`, off until enabled in the desktop app's Settings > Trust. |
| `trust-grants` | 3 | Protected | Foreman, Workflow, Inspector and Shipping `repoAllowlist` grants and effective Check execution. UI `trustStaged` is local matrix staging. |
| `trusted-folders` | 3 | Protected | `trust.folders` (Trusted folders, offered while the `trusted-folders` flag is on) names the folder entries in the Foreman, Workflow and Inspector lists, and trusting a folder outside the index adds it to Repository Index `directories`. It is refused for reads and writes because a folder grant covers every repository that lands in it, including ones an agent clones. |
| `plugins-add` | 3 | Protected | Adds a plugin from a folder or Git link as a waiting copy (`ui_plugins`), offered while the `plugins` flag is on. An agent uses `mctl plugin add`, which can only add. |
| `plugin-screens` | 3 | Protected | The plugin board and conversation window used in place of the built-in ones (`plugins`), offered under the layout anchor while the `plugins` flag is on. It decides whose code is on screen. |
| `plugins-list` | 3 | Protected | Approves, checks for updates, goes back to the version before, turns on or off and removes plugins (`ui_plugins`, `ui_plugin_versions`), offered while the `plugins` flag is on. An approved plugin acts with the operator's authority, so approving needs a click in the desktop app. Also shows each plugin's recent activity, and starts background work again after one got stuck. |

## Controls without individual search entries

| Surface | Phase | Disposition | Owner and leaves |
| --- | --- | --- | --- |
| `inbox-workflowRuns` | 3 | Read-only | Sessions can read `inbox.categories.workflowRuns` with Workflow attention and Inbox in the title bar enabled. Only the operator may hide recovery requests for the whole machine. |
| `inbox-workflow-alerts` | 3 | Read-only | Sessions can find and read `inbox.workflowRuns.alerts` while `workflow-inbox-cards` is enabled. Only the operator can change it through `PUT /api/ui/config` because it controls desktop interruptions. Values are `off` (default), `hard` and `all`. |
| `inbox-workflow-stall` | 3 | Read-only | Sessions can find and read `inbox.workflowRuns.stallMinutes` while `workflow-inbox-cards` is enabled. Only the operator can change it through `PUT /api/ui/config` because it sets the attention threshold for all runs. Whole minutes from 5 to 240, default 30. |
| Display and dashboard chrome | 2 | Read/write | Installation-wide UI config `keybindingHints`, dock, fold, and rail width state (`residentDrawerPinned`, `conversationRailCollapsed`, `blockedFrameCollapsed`, `collapsedBoardColumns`, `sessionRailFolded`, `sessionRailWidth`), the Copilot console's `copilot.dock` and `copilot.size` while the `copilot` preview is on, the Scouts reader's `scoutHeaderCollapsed` and `scoutPromptHeight` while the `scout-reader-layout` preview is on, and individual alerts preferences. Expanded Board columns and per-conversation view overrides are window-local. The console's open state, left-dock width and dragged height are saved in `ui.copilot` by the console itself, with no search entries. |
| Keyboard | 3 | Operational | Reset all shortcuts replaces the full map. Per-chord settings are assigned to phase 2. |
| Setup and tours | 3 | Read/write and protected | `ui.showToursOnStartup` and `dispatch.launcher.prompt` use their existing owners. The desktop updater owns Alpha, which can enable multiple previews, and install/restart. Tour launch, dismissal and announcements are runtime state. |
| Setup integrations | 3 | Protected and operational | Connection, repair, installation, provider login, model refresh and diagnostics stay with the operator. |
| Harnesses | 2 | Read/write | Default advisor choice per capable harness. |
| Harness advisor model overrides | 3 | Read/write | One binding per supported shipped, discovered or previously stored model. Null clears one override through the Harnesses owner. |
| Models | 3 | Protected and operational | Provider login, model refresh and readiness have their own operator flows. |
| Foreman | 2 | Read/write | `triage`, `maxFixAttempts`, `maxFixRounds`, `wrapupTriggers`, per-harness backlog model and `maxSessions`. |
| Foreman | 3 | Protected | `enabled`, action `mode`, `autoApproveAccess`, repository grants and standing instructions confer authority. |
| Inspector | 2 | Read/write and operational | `maxCommentsPerRound` is a preference. Per-PR review, posting and resolution are actions. |
| Local Inspector | 3 | Protected | Manage `localReview` in Inspector settings while the Local Inspector preview is enabled. |
| Foreman automation | 2 | Protected | `wrapup`, `trackReviewFeedback`, `trackCiFailures`, `keepShipTasksMoving`, `autoSubmitUnstartedWorkflows`, `autoBacklog` and `backlogRespectOpenPrs` can enable unattended actions. |
| Repository worktree overrides | 3 | Read/write and protected | `worktrees.preservePaths` is protected because the operator chooses which ignored files checks can see. Edit preserved dependency paths under Settings > Worktrees for each pool. Per-repository enabled and slot limits are writable for registered pools and existing overrides. Resetting an entire override can remove setup argv and dependency claims, which are operator-controlled. |
| Shipping | 3 | Read/write and protected | **Auto-complete tasks** (`shipping.closeSessionAfterMerge`) controls whether to close idle assigned sessions after their merged tasks complete. CodeRabbit follow-up and merge grants require the operator. |
| Task shaping | 3 | Protected and operational | Per-shaper code, environment references, service and timeout policy, imports, selection, enablement and dry runs determine what executes at dispatch. UI `shapingSignInReminders` holds the sign-in lapse banner's **Remind me tomorrow** times by connection id. It is operational and carries no setting key: the banner button is its only writer, a restored snapshot must not silence another machine's banner, and a session has no reason to read or set it. |
| Voice | 3 | Read/write and protected | The built-in recognition backend and speech voice are writable, subject to the launch override and available voice catalog. Microphone arming, hotkey registration, external decision provider, key management, model installation and audition remain operator controls. |
| Voice live transcript | 3 | Read/write and protected | Transcript style, corner and word limit are presentation preferences. Turning the transcript on or off determines whether captured speech appears on screen and remains operator-only. |
| Trust and workflow matrix | 3 | Protected and operational | Staging rows, batch grants and Check arming are operator controls. |
| Topbar and app preferences | 3 | Read/write and operational | Away stall detection and its three thresholds use Away config. Away presence, Keep Awake, pause, focus and priority are live machine actions. Expanded Board columns and view overrides belong to the window that created them. A session supplies no dashboard window identity. |
| Library and resident configuration | 3 | Protected and operational | Resident skill paths choose instructions loaded into future sessions. MCP commands, env values, profiles, permissions and Library definitions have dedicated authority and lifecycle flows. |
| Resident loop schedule | 3 | Read/write for the owning resident, read-only otherwise | With `resident-loop-settings` enabled, `residents.<profile-id>.loopSchedule` exposes active hours and default wake cadence. Profile revisions version the replacement. Built-in self-edits save schedule-only overrides on their shipped defaults. |
| Resident Remote Control on while running | 3 | Read-only | With `remote-control` enabled, `residents.remoteControl.onWhileRunning` maps each live profile resident's id to whether its current revision turns Remote Control on as each run starts (`ResidentProfileRevision.remoteControl.onWhileRunning`). Copilot is not listed. It is never writable from a session: it exposes the session to every device signed in to the operator's claude.ai account. The operator turns it on in the resident profile editor under Authority, where the save asks for confirmation, and the profile routes refuse any caller that is not the dashboard's own page. |

## Implementation decisions

- Session access ships with explicit desktop Trust consent for new and upgraded installations, which is its one gate. The fixed tool definition is untouched.
- Individual flag writes use the same service and event as dashboard writes. The registry marks grants and indirect paths to microphone capture as protected.
- Retention decreases, report muting and unmuting, live Inspector activation and desktop shortcut reservations retain their operator pathways. Tool reads project only the selected safe leaf.
- Workflow defaults expose the effective selection. The built-in choice removes that kind’s stored override and reads back the effective workflow.
- Worktree preferences target Git common directories already registered in the pool catalog or the policy store. Per-window ephemeral state retains its originating window as the only target.
