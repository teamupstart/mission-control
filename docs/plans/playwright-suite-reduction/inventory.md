# Playwright inventory

[Return to the reduction plan](plan.md) · [Read the comparison register](audit.md)

## Ten main push runs

Consecutive first attempts through the baseline commit, newest first. Each row uses 90 GitHub Actions E2E job logs. All are on 28 Dec 2026 UTC. Links may require repository access. Counts come from Playwright summaries. Passed excludes recovered retries. “Runner min” sums test-command intervals over shards. “Max s” is the longest single interval and “Span s” runs from the earliest command to the last pass summary. A run may have a failed case and a pass summary for its other cases.

| CI run | Listed | Passed | Skip | Recovered | Failed | Runner min | Max s | Span s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [52378838725](https://github.com/teamupstart/mission-control/actions/runs/52378838725) | 4146 | 3974 | 170 | 2 | 0 | 416.5 | 522 | 1064 |
| [52378486910](https://github.com/teamupstart/mission-control/actions/runs/52378486910) | 4146 | 3974 | 170 | 2 | 0 | 410.8 | 534 | 539 |
| [52368073155](https://github.com/teamupstart/mission-control/actions/runs/52368073155) | 4144 | 3971 | 170 | 3 | 0 | 415.7 | 474 | 492 |
| [52367946816](https://github.com/teamupstart/mission-control/actions/runs/52367946816) | 4140 | 3968 | 170 | 2 | 0 | 416.6 | 627 | 644 |
| [52367911869](https://github.com/teamupstart/mission-control/actions/runs/52367911869) | 4138 | 3965 | 170 | 2 | 1 | 408.8 | 565 | 580 |
| [52358683896](https://github.com/teamupstart/mission-control/actions/runs/52358683896) | 4138 | 3965 | 170 | 3 | 0 | 421.3 | 505 | 522 |
| [52353073977](https://github.com/teamupstart/mission-control/actions/runs/52353073977) | 4137 | 3962 | 170 | 5 | 0 | 410.3 | 558 | 563 |
| [52346468408](https://github.com/teamupstart/mission-control/actions/runs/52346468408) | 4136 | 3962 | 170 | 4 | 0 | 417.5 | 539 | 1150 |
| [52334674616](https://github.com/teamupstart/mission-control/actions/runs/52334674616) | 4136 | 3966 | 170 | 0 | 0 | 416.7 | 559 | 578 |
| [52330098286](https://github.com/teamupstart/mission-control/actions/runs/52330098286) | 4136 | 3962 | 170 | 4 | 0 | 409 | 545 | 1208 |

## Failures by file and title

One row per distinct file and qualified title with a failed initial attempt. Matching across line movement keeps Inspector recovery in one row. Failed means still red on retry. A later passing commit is never counted as a retry.

| Spec stem | Title | Recovered | Failed |
| --- | --- | --- | --- |
| board-card-workflow-details-upgrade | an upgraded profile that customised this panel still gets Workflow details off | 1 | 0 |
| context-menu | context actions work by pointer and keyboard without leaking keys to the dashboard | 1 | 0 |
| conversation-mockup-artifacts | mock-ups written while the conversation is open are linked and previewed inline | 1 | 0 |
| conversation-rail-fold | the strip names the Yours tab when Yours is the one that was up | 1 | 0 |
| copilot-acting | asked to, Copilot creates, edits and cancels a recurring mission | 2 | 0 |
| effort-next-turn | a Codex effort chosen mid-turn reads as pending and settles on the next turn | 1 | 0 |
| inbox-notifications | at the desk, a report posted while this window was disconnected keeps its own notification on reconnect | 1 | 0 |
| inbox-workflow-runs | overdue waits › Inspector recovery › a recovered mixed-case PR run completes and leaves the stalled Inbox | 3 | 1 |
| local-review-gate | a workflow version without the Local Inspector stage keeps the GitHub review | 1 | 0 |
| managed-episodes | child-process SDK recovery › Retry shutdown closes the recordless episode after verified service rollover | 1 | 0 |
| managed-episodes | managed terminal › recent closed history keeps older Resume, Complete and Retry shutdown actions available after restart | 1 | 0 |
| mission-after-work-workflow | a saved mission switched to ship before the rows load still counts as on its kind's row | 1 | 0 |
| orca-authoring-pages | Library, Workflow Canvas, and Persona, Command, and Action editors render cleanly in Orca Dark and Orca Light | 1 | 0 |
| plan-contract | a plan dispatched with its default review receives the frozen plan evidence contract | 1 | 0 |
| plan-mockup-links | a checkout link clicked before its file check answers waits for it instead of reloading the dashboard | 1 | 0 |
| repo-setup-nudge | two attached repositories each get their own row, and a choice for one leaves the other | 1 | 0 |
| shipping-stacking | a child merged into its finished parent's branch reads Stack broken, keeps its task open, and offers the recovery prompt | 1 | 0 |
| update-node-preflight | binary installed app downloads and restarts without a Node preflight | 1 | 0 |
| voice-confirmation-setting | the Tray popover route switches at the displayed deadline while disconnected | 1 | 0 |
| voice-picker | Cancel sample drops an audition waiting for a speech speed save | 1 | 0 |
| voice-practice | a granted listener starts practice despite an unavailable shell, listener loss keeps the same agents for typing, and Voice off closes them | 1 | 0 |
| voice-practice | every step passes by voice through the real router, and Practise again starts over | 1 | 0 |
| voice-surface-placement | Phase 3 runtime positioning, collisions, and host-move preservation › Scenario A: split placement, compact vs expanded Top-center errors, Live transcript lift, dismiss/drag, and standalone mute-failure activation | 1 | 0 |
| working-indicator | a working row carries a ticking clock, and with both unchecked it is the only mark | 1 | 0 |

## Reproducing the measurements

Use the run links above with GitHub Actions read access. Download each run's log archive with `gh api repos/teamupstart/mission-control/actions/runs/RUN_ID/logs` into a private temporary location. Read the 90 top-level job logs whose names include `e2e (shard`. Strip ANSI escapes. Use the timestamp of the command group for `npm run test:e2e`, then the Running banner, then the last passed, failed, skipped or flaky result summary on that shard. Sum the command intervals for runner time. Take the latest end minus the earliest start for span. These measures exclude separate install steps and waiting for runners before the first command.

For Chromium result lines, use the path, line, title with describe hierarchy, outcome symbol, retry marker and reported ms, s or m. A case is flaky here when its first attempt failed and its retry passed in the same run. Count a fail on both attempts once in the failure column. Match retries by title on the same file and line. Exclude skips and retries from first-duration percentiles and use nearest rank. Playwright rounds its printed times, especially in minutes. The sums inherit that rounding. Reconcile each run's Running totals with the four final outcomes. For the baseline join to the collected list as detailed in the comparison register.

## Reading the inventory

Every row names `e2e/specs/<stem>.spec.ts` at ec551ed535. Search by stem. Cases include skips. Lines include comments and helpers. Seconds sum initial non-skipped Playwright durations for this single baseline, rounded to tenths per file. R is recoveries across the ten runs, a separate observation. A–E codes mark files with named work in the root plan. F1–F4 are counts left for review after excluding both sides of A–E and skips. A zero opportunity count does not imply zero value.

**Reconciliation** · 737 files · 254,160 lines · 4,146 cases = 170 skips + 147 named cases + 571 generated (F1) + 624 routed (F2) + 1,026 server/data (F3) + 1,608 other (F4). Only 75 of the 147 named cases are candidates to leave Playwright.

### a11y-sessions-board to board-empty-columns

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a11y-sessions-board | 2 | 0 | 96 | 19 | 0 |  | 0 | 0 | 0 | 2 |
| a11y-settings | 5 | 0 | 96 | 51 | 0 |  | 0 | 0 | 0 | 5 |
| a11y-workflows | 1 | 0 | 64 | 9 | 0 |  | 0 | 0 | 0 | 1 |
| achievements-celebrations | 19 | 0 | 608 | 321.8 | 0 |  | 9 | 1 | 1 | 8 |
| achievements-page | 18 | 0 | 537 | 224.8 | 0 |  | 7 | 0 | 2 | 9 |
| achievements-tour-guide | 3 | 0 | 151 | 35.5 | 0 |  | 0 | 0 | 1 | 2 |
| action-rail | 6 | 0 | 428 | 63.4 | 0 |  | 0 | 2 | 0 | 4 |
| active-task-policy | 1 | 0 | 79 | 13.7 | 0 |  | 0 | 1 | 0 | 0 |
| advisor-harness-settings | 10 | 0 | 354 | 123.4 | 0 |  | 0 | 0 | 1 | 9 |
| advisor-visibility | 1 | 0 | 118 | 19.9 | 0 |  | 0 | 0 | 0 | 1 |
| agent-environment | 16 | 0 | 324 | 240.4 | 0 | C1,D3 | 2 | 2 | 5 | 1 |
| agent-sdk-auth-recovery | 2 | 0 | 174 | 83.6 | 0 |  | 0 | 0 | 1 | 1 |
| agent-sdk-capacity-retry | 1 | 0 | 75 | 31.2 | 0 |  | 0 | 0 | 0 | 1 |
| alpha-pending-build | 1 | 0 | 152 | 16.8 | 0 |  | 0 | 0 | 0 | 1 |
| alpha-updates | 3 | 0 | 197 | 40.9 | 0 |  | 0 | 0 | 0 | 3 |
| async-input-answer-cards | 8 | 0 | 457 | 157.1 | 0 |  | 0 | 4 | 3 | 1 |
| async-input-ask-and-continue | 3 | 0 | 242 | 54.4 | 0 |  | 0 | 0 | 2 | 1 |
| async-input-dashboard | 5 | 0 | 486 | 92.5 | 0 |  | 0 | 0 | 3 | 2 |
| attachment-preview | 4 | 0 | 233 | 46.7 | 0 |  | 0 | 0 | 0 | 4 |
| attention-inbox-dismiss | 13 | 2 | 1256 | 242.4 | 0 |  | 0 | 7 | 0 | 4 |
| attention-pills-agree | 1 | 0 | 166 | 14.7 | 0 |  | 0 | 0 | 0 | 1 |
| auto-mode-and-mode-indicator | 3 | 0 | 304 | 60.9 | 0 |  | 0 | 0 | 3 | 0 |
| automatic-worktree-cleanup | 5 | 0 | 351 | 100.8 | 0 |  | 0 | 2 | 3 | 0 |
| background-agents-display-choice | 3 | 0 | 432 | 60.3 | 0 |  | 0 | 0 | 2 | 1 |
| background-service | 9 | 0 | 271 | 187.8 | 0 |  | 0 | 1 | 0 | 8 |
| backlog-bulk-edit | 4 | 0 | 306 | 74.7 | 0 |  | 0 | 1 | 1 | 2 |
| backlog-card-title | 1 | 0 | 88 | 16 | 0 |  | 0 | 0 | 0 | 1 |
| backlog-delete-close-source | 5 | 0 | 697 | 138.6 | 0 |  | 0 | 0 | 2 | 3 |
| backlog-dependencies | 25 | 0 | 853 | 831.2 | 0 |  | 9 | 9 | 3 | 4 |
| backlog-planner-task-titles | 1 | 0 | 122 | 26.8 | 0 |  | 0 | 0 | 1 | 0 |
| backlog-reorder | 8 | 0 | 690 | 168 | 0 |  | 2 | 1 | 1 | 4 |
| backlog-search-filter | 9 | 0 | 741 | 121.3 | 0 |  | 0 | 0 | 5 | 4 |
| backlog-task-delete | 3 | 0 | 210 | 33.2 | 0 |  | 0 | 1 | 0 | 2 |
| backlog-trust-alert | 1 | 0 | 193 | 14.5 | 0 |  | 0 | 0 | 0 | 1 |
| bare-repository-discovery | 1 | 0 | 58 | 14.2 | 0 |  | 0 | 0 | 1 | 0 |
| binary-enrollment | 6 | 0 | 119 | 68.3 | 0 |  | 6 | 0 | 0 | 0 |
| binary-install-window | 5 | 5 | 65 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| binary-update-download | 11 | 0 | 322 | 126.1 | 0 |  | 11 | 0 | 0 | 0 |
| board-background-agents | 2 | 0 | 188 | 35.8 | 0 |  | 0 | 0 | 0 | 2 |
| board-blocked-placement | 1 | 0 | 331 | 42.2 | 0 |  | 0 | 0 | 1 | 0 |
| board-card-customization | 2 | 0 | 246 | 31.2 | 0 |  | 0 | 0 | 0 | 2 |
| board-card-jump-shortcut | 6 | 0 | 737 | 128.5 | 0 |  | 0 | 0 | 2 | 4 |
| board-card-phase-meter | 3 | 3 | 447 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| board-card-preview | 2 | 0 | 183 | 31.9 | 0 |  | 0 | 0 | 0 | 2 |
| board-card-workflow-details | 1 | 0 | 258 | 37.9 | 0 |  | 0 | 0 | 0 | 1 |
| board-card-workflow-details-upgrade | 1 | 0 | 100 | 21.8 | 1 |  | 0 | 0 | 1 | 0 |
| board-card-workflow-progress | 1 | 0 | 221 | 38.9 | 0 |  | 0 | 0 | 0 | 1 |
| board-card-worktree | 1 | 0 | 104 | 24.4 | 0 |  | 0 | 0 | 0 | 1 |
| board-column-width | 4 | 0 | 307 | 101.3 | 0 |  | 0 | 0 | 0 | 4 |
| board-empty-columns | 4 | 0 | 369 | 80.4 | 0 |  | 0 | 0 | 1 | 3 |

### board-held-by-workflow to copilot-first-run

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| board-held-by-workflow | 10 | 0 | 576 | 334.5 | 0 |  | 2 | 0 | 7 | 1 |
| board-repo-groups | 4 | 0 | 386 | 109.5 | 0 |  | 0 | 0 | 0 | 4 |
| board-sidebar | 4 | 0 | 271 | 130.6 | 0 |  | 0 | 1 | 1 | 2 |
| board-terminal-background-agents | 2 | 0 | 274 | 41.9 | 0 |  | 0 | 0 | 2 | 0 |
| board-tile-workflow-click | 2 | 0 | 239 | 53.4 | 0 |  | 0 | 0 | 0 | 2 |
| boot-loading-screen | 1 | 0 | 62 | 19.5 | 0 |  | 0 | 1 | 0 | 0 |
| browser-build-isolation | 1 | 0 | 36 | 16.5 | 0 |  | 0 | 1 | 0 | 0 |
| builtin-workflow-round-limit | 7 | 0 | 492 | 120.7 | 0 |  | 0 | 3 | 3 | 1 |
| chat-kind | 6 | 0 | 393 | 107.7 | 0 |  | 0 | 0 | 3 | 3 |
| claude-model-catalog | 3 | 0 | 66 | 40.1 | 0 |  | 2 | 0 | 1 | 0 |
| clone-from-repo-field | 27 | 0 | 1089 | 473.5 | 0 |  | 0 | 4 | 2 | 21 |
| cmux-legacy-cleanup | 1 | 0 | 69 | 20.7 | 0 |  | 0 | 0 | 1 | 0 |
| code-block-copy | 1 | 0 | 198 | 31 | 0 |  | 0 | 0 | 1 | 0 |
| code-design-reviewer | 1 | 0 | 100 | 13.9 | 0 |  | 0 | 0 | 0 | 1 |
| coderabbit-workflows | 33 | 0 | 806 | 1019.1 | 0 |  | 11 | 0 | 4 | 18 |
| codex-background-agents | 1 | 0 | 78 | 19.8 | 0 |  | 0 | 0 | 1 | 0 |
| codex-failed-turn-conversation | 1 | 0 | 90 | 13.2 | 0 |  | 0 | 0 | 0 | 1 |
| codex-item-completed-conversation | 1 | 0 | 146 | 16.6 | 0 |  | 0 | 0 | 1 | 0 |
| codex-model-catalog | 1 | 0 | 167 | 20 | 0 |  | 0 | 0 | 1 | 0 |
| codex-session-scoped-skills | 7 | 0 | 312 | 114.3 | 0 |  | 0 | 0 | 3 | 4 |
| complete-and-close | 1 | 0 | 64 | 18.9 | 0 |  | 0 | 0 | 0 | 1 |
| composer-editor | 7 | 0 | 350 | 96.4 | 0 |  | 0 | 0 | 1 | 6 |
| conductor-hidden | 4 | 0 | 126 | 31.1 | 0 |  | 0 | 0 | 0 | 4 |
| conductor-live-ingest | 2 | 2 | 284 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| conductor-loops | 9 | 9 | 1144 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| conductor-planning-continuity | 3 | 3 | 718 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| console-header-identity | 5 | 0 | 351 | 71.6 | 0 |  | 0 | 0 | 0 | 5 |
| console-header-one-row | 4 | 0 | 651 | 92.9 | 0 |  | 0 | 0 | 0 | 4 |
| console-tabs-toolbar | 8 | 0 | 486 | 127.6 | 0 |  | 2 | 0 | 0 | 6 |
| console-toolbar-alignment | 4 | 0 | 374 | 72.3 | 0 |  | 0 | 1 | 0 | 3 |
| context-menu | 1 | 0 | 348 | 21.1 | 1 |  | 0 | 0 | 1 | 0 |
| continue-in-terminal-mode | 2 | 0 | 219 | 33.4 | 0 |  | 2 | 0 | 0 | 0 |
| conversation-background-agents | 8 | 0 | 542 | 169.7 | 0 |  | 0 | 3 | 2 | 3 |
| conversation-band-optional | 3 | 0 | 301 | 83.2 | 0 |  | 0 | 0 | 0 | 3 |
| conversation-file-link-first-open | 1 | 0 | 123 | 26.7 | 0 |  | 0 | 0 | 1 | 0 |
| conversation-header-preview | 3 | 0 | 189 | 46.6 | 0 |  | 0 | 0 | 0 | 3 |
| conversation-html-artifact-preview | 5 | 0 | 549 | 134 | 0 |  | 0 | 1 | 0 | 4 |
| conversation-in-progress-row | 4 | 0 | 367 | 93.9 | 0 |  | 0 | 0 | 0 | 4 |
| conversation-mockup-artifacts | 4 | 0 | 357 | 88 | 1 |  | 0 | 0 | 1 | 3 |
| conversation-observed-activity | 3 | 0 | 181 | 60.6 | 0 |  | 0 | 0 | 0 | 3 |
| conversation-rail-fold | 5 | 0 | 236 | 111.5 | 1 |  | 0 | 0 | 0 | 5 |
| conversation-task-switch-scroll | 5 | 0 | 117 | 171.8 | 0 |  | 5 | 0 | 0 | 0 |
| conversation-task-titles | 5 | 0 | 335 | 106 | 0 |  | 0 | 0 | 0 | 5 |
| conversation-terminal-view | 7 | 0 | 663 | 158.8 | 0 |  | 0 | 0 | 2 | 5 |
| conversation-yours-rail | 8 | 0 | 646 | 164.7 | 0 |  | 0 | 0 | 0 | 8 |
| copilot-acting | 7 | 0 | 320 | 137.7 | 2 |  | 0 | 0 | 1 | 6 |
| copilot-console | 7 | 0 | 403 | 122.1 | 0 |  | 0 | 0 | 2 | 5 |
| copilot-default-on | 4 | 0 | 180 | 44.2 | 0 |  | 0 | 0 | 0 | 4 |
| copilot-fallback | 1 | 0 | 82 | 20.3 | 0 |  | 0 | 0 | 0 | 1 |
| copilot-first-run | 3 | 0 | 108 | 46.5 | 0 |  | 0 | 2 | 0 | 1 |

### copilot-links-highlight to ensemble-live-review

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| copilot-links-highlight | 1 | 0 | 74 | 22.1 | 0 |  | 0 | 0 | 0 | 1 |
| copilot-memory | 2 | 0 | 131 | 50.1 | 0 |  | 0 | 0 | 2 | 0 |
| copilot-page-room | 5 | 0 | 186 | 77.8 | 0 |  | 0 | 0 | 0 | 5 |
| copilot-residents-section | 4 | 0 | 298 | 89.4 | 0 |  | 0 | 1 | 2 | 1 |
| copilot-restart | 4 | 0 | 119 | 61.4 | 0 |  | 3 | 0 | 1 | 0 |
| copilot-tab-work-stream-rail | 1 | 0 | 138 | 22.8 | 0 |  | 0 | 0 | 0 | 1 |
| copilot-tips | 2 | 0 | 85 | 32.9 | 0 |  | 0 | 0 | 0 | 2 |
| copilot-upgrade-recovery | 4 | 0 | 249 | 106.1 | 0 |  | 0 | 0 | 4 | 0 |
| copilot-voice | 1 | 0 | 64 | 17 | 0 |  | 0 | 0 | 0 | 1 |
| copy-confirms-and-reports | 5 | 0 | 318 | 57.4 | 0 |  | 0 | 1 | 0 | 4 |
| cost-chip | 9 | 0 | 442 | 91.4 | 0 |  | 0 | 0 | 1 | 8 |
| cost-managed-policy | 2 | 0 | 175 | 18.7 | 0 |  | 0 | 0 | 2 | 0 |
| cross-repo-plan-tasks | 1 | 0 | 207 | 15.9 | 0 |  | 0 | 0 | 1 | 0 |
| daemon-history-load | 2 | 0 | 83 | 37.8 | 0 |  | 0 | 1 | 1 | 0 |
| default-on-upgrade | 2 | 0 | 129 | 20.8 | 0 |  | 0 | 0 | 1 | 1 |
| desktop-skin-first-paint | 2 | 2 | 251 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| desktop-startup | 9 | 9 | 171 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| desktop-voice-edge | 1 | 1 | 98 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| desktop-voice-pill-stack | 5 | 5 | 242 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| desktop-voice-tray | 6 | 6 | 505 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| dialog-default-action | 10 | 0 | 290 | 157.8 | 0 |  | 4 | 2 | 2 | 2 |
| diff-comment-parity | 5 | 0 | 660 | 137.7 | 0 |  | 0 | 0 | 1 | 4 |
| diff-line-comments | 5 | 0 | 546 | 113.8 | 0 |  | 0 | 3 | 0 | 2 |
| diff-open-in-files | 3 | 0 | 275 | 66.7 | 0 |  | 0 | 0 | 1 | 2 |
| diff-performance | 1 | 0 | 78 | 24.9 | 0 |  | 0 | 0 | 1 | 0 |
| dispatch-and-converse | 16 | 0 | 1507 | 379.4 | 0 |  | 0 | 0 | 6 | 10 |
| dispatch-backlog-autopilot | 1 | 0 | 89 | 15.5 | 0 |  | 0 | 0 | 0 | 1 |
| dispatch-environment-warning | 7 | 0 | 345 | 73.4 | 0 |  | 0 | 1 | 0 | 6 |
| dispatch-hook-script-warning | 4 | 0 | 314 | 42.4 | 0 |  | 0 | 0 | 0 | 4 |
| dispatch-launch-failure | 11 | 0 | 521 | 181.2 | 0 |  | 2 | 0 | 4 | 5 |
| dispatch-live-delivery-trust-link | 2 | 0 | 171 | 24.7 | 0 |  | 0 | 0 | 0 | 2 |
| dispatch-modes | 5 | 0 | 453 | 100.2 | 0 |  | 0 | 0 | 4 | 1 |
| dispatch-pending-placeholder | 2 | 0 | 202 | 30.9 | 0 |  | 2 | 0 | 0 | 0 |
| dispatch-persona | 4 | 1 | 362 | 72.4 | 0 |  | 0 | 0 | 3 | 0 |
| dispatch-repo-picker-cache | 9 | 0 | 385 | 116.5 | 0 |  | 0 | 2 | 2 | 5 |
| dispatch-repo-root-unanswered | 1 | 0 | 79 | 9.5 | 0 |  | 0 | 0 | 0 | 1 |
| dispatch-restart-recovery | 5 | 0 | 357 | 69.8 | 0 |  | 0 | 0 | 1 | 4 |
| dispatch-trust-card | 32 | 0 | 1492 | 440 | 0 |  | 0 | 17 | 5 | 10 |
| display-choice-scroll | 4 | 0 | 127 | 45.3 | 0 |  | 3 | 0 | 0 | 1 |
| display-settings-hub | 5 | 0 | 633 | 65.7 | 0 |  | 0 | 1 | 0 | 4 |
| document-kind | 6 | 0 | 191 | 101.3 | 0 |  | 0 | 0 | 4 | 2 |
| draft-pr-policy | 3 | 0 | 101 | 85.6 | 0 |  | 2 | 0 | 1 | 0 |
| driver-git-responsiveness | 1 | 0 | 89 | 49.3 | 0 |  | 0 | 0 | 0 | 1 |
| driver-question-in-conversation | 4 | 0 | 256 | 77.8 | 0 |  | 0 | 0 | 0 | 4 |
| effort-chip-sdk | 1 | 0 | 129 | 20.9 | 0 |  | 0 | 0 | 0 | 1 |
| effort-next-turn | 1 | 0 | 220 | 34.4 | 1 |  | 0 | 0 | 0 | 1 |
| ensemble-candidate-title-prefix | 1 | 0 | 34 | 16.2 | 0 |  | 0 | 0 | 1 | 0 |
| ensemble-detail-loads | 3 | 0 | 382 | 105.4 | 0 |  | 0 | 2 | 0 | 1 |
| ensemble-failure-actions | 1 | 0 | 186 | 28.2 | 0 |  | 0 | 0 | 0 | 1 |
| ensemble-live-review | 1 | 0 | 182 | 49.4 | 0 |  | 0 | 0 | 1 | 0 |

### ensemble-review-restart to foreman-settings-tabs

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ensemble-review-restart | 3 | 0 | 348 | 102.1 | 0 |  | 0 | 0 | 0 | 3 |
| enterprise-packages | 1 | 0 | 68 | 21.8 | 0 |  | 0 | 0 | 0 | 1 |
| episode-attention | 2 | 0 | 54 | 40.8 | 0 |  | 0 | 2 | 0 | 0 |
| external-sessions-setting | 2 | 0 | 203 | 51 | 0 |  | 0 | 0 | 2 | 0 |
| factory-dispatch | 4 | 0 | 483 | 173.9 | 0 |  | 0 | 0 | 2 | 2 |
| fast-terminal-delivery | 1 | 0 | 95 | 25.2 | 0 |  | 0 | 0 | 0 | 1 |
| feature-flags | 10 | 0 | 423 | 274.3 | 0 |  | 0 | 5 | 3 | 2 |
| feature-flags-populated | 4 | 0 | 390 | 119.5 | 0 |  | 0 | 3 | 0 | 1 |
| feature-flags-stream | 1 | 0 | 91 | 22.6 | 0 |  | 0 | 0 | 1 | 0 |
| file-comment-auto-send | 5 | 0 | 530 | 173.2 | 0 |  | 0 | 0 | 2 | 3 |
| file-comment-dispatch-performance | 2 | 1 | 389 | 38.2 | 0 |  | 0 | 0 | 1 | 0 |
| file-comment-follow-up-after-edit | 2 | 0 | 282 | 50.3 | 0 |  | 0 | 0 | 0 | 2 |
| file-comment-outdated | 1 | 0 | 287 | 36.1 | 0 |  | 0 | 0 | 0 | 1 |
| file-comment-preview-surfaces | 22 | 0 | 1128 | 563.5 | 0 |  | 0 | 0 | 0 | 22 |
| file-comment-reachable-and-wrapped | 3 | 0 | 337 | 73 | 0 |  | 0 | 0 | 0 | 3 |
| file-comment-typing | 1 | 0 | 220 | 72 | 0 |  | 0 | 0 | 1 | 0 |
| file-comment-walkthrough | 3 | 0 | 520 | 96.1 | 0 |  | 0 | 0 | 1 | 2 |
| file-conflict-copy-local | 3 | 0 | 258 | 65.6 | 0 |  | 0 | 0 | 0 | 3 |
| file-default-view | 11 | 0 | 649 | 198.3 | 0 |  | 0 | 0 | 0 | 11 |
| file-find-in-document | 13 | 0 | 883 | 227.2 | 0 |  | 0 | 0 | 1 | 12 |
| file-line-comments | 14 | 0 | 1262 | 307.7 | 0 |  | 0 | 7 | 0 | 7 |
| file-list-resize | 1 | 0 | 164 | 22.9 | 0 |  | 0 | 0 | 0 | 1 |
| file-mermaid-preview | 1 | 0 | 174 | 32.7 | 0 |  | 0 | 0 | 0 | 1 |
| file-publish-artifact | 7 | 0 | 460 | 128.8 | 0 |  | 0 | 4 | 1 | 2 |
| filed-plan-decisions | 1 | 0 | 180 | 18.3 | 0 |  | 0 | 0 | 0 | 1 |
| filed-plan-revision | 2 | 0 | 215 | 27.1 | 0 |  | 0 | 1 | 0 | 1 |
| first-run-clone-card | 41 | 0 | 1250 | 661.4 | 0 |  | 2 | 11 | 7 | 21 |
| first-run-empty-states | 8 | 0 | 353 | 144.5 | 0 |  | 0 | 0 | 1 | 7 |
| fixture-startup | 1 | 0 | 18 | 10.6 | 0 |  | 0 | 0 | 0 | 1 |
| flag-graduation-defaults | 4 | 0 | 208 | 87.9 | 0 |  | 0 | 0 | 3 | 1 |
| fleet-card-search | 2 | 0 | 174 | 45.6 | 0 |  | 0 | 0 | 2 | 0 |
| fleet-pr-filter | 1 | 0 | 124 | 28.7 | 0 |  | 0 | 0 | 0 | 1 |
| focused-inbox-automatic | 1 | 0 | 201 | 72 | 0 |  | 0 | 0 | 1 | 0 |
| focused-inbox-controls | 3 | 0 | 1159 | 177 | 0 |  | 0 | 3 | 0 | 0 |
| focused-inbox-phase2 | 5 | 0 | 438 | 271.8 | 0 |  | 0 | 0 | 5 | 0 |
| focused-inbox-reports | 1 | 0 | 274 | 60 | 0 |  | 0 | 0 | 1 | 0 |
| focused-inbox-summaries | 2 | 0 | 375 | 100.2 | 0 |  | 0 | 1 | 1 | 0 |
| foreman-cheap-tier-default | 1 | 0 | 46 | 20.2 | 0 |  | 0 | 0 | 0 | 1 |
| foreman-composer-activity | 1 | 0 | 99 | 19.6 | 0 |  | 0 | 0 | 0 | 1 |
| foreman-decision-ledger | 5 | 0 | 325 | 65.3 | 0 |  | 0 | 0 | 0 | 5 |
| foreman-errors | 3 | 0 | 261 | 84.5 | 0 |  | 0 | 1 | 2 | 0 |
| foreman-guide | 3 | 0 | 220 | 75.6 | 0 |  | 2 | 0 | 1 | 0 |
| foreman-invite | 4 | 0 | 344 | 76 | 0 |  | 0 | 2 | 0 | 2 |
| foreman-max-agents | 1 | 0 | 55 | 13.4 | 0 |  | 0 | 0 | 1 | 0 |
| foreman-note-retires-on-your-answer | 4 | 0 | 433 | 80.6 | 0 |  | 0 | 0 | 1 | 3 |
| foreman-planner-health | 1 | 0 | 115 | 22.1 | 0 |  | 0 | 0 | 0 | 1 |
| foreman-pr-defaults | 1 | 0 | 62 | 24.7 | 0 |  | 0 | 0 | 1 | 0 |
| foreman-profile | 2 | 0 | 301 | 43.4 | 0 |  | 0 | 1 | 0 | 1 |
| foreman-recovery-posts-once | 2 | 0 | 299 | 36.9 | 0 |  | 0 | 0 | 0 | 2 |
| foreman-settings-tabs | 5 | 0 | 205 | 75 | 0 |  | 0 | 0 | 0 | 5 |

### fresh-install-defaults to inbox-stuck-primaries-cmd-enter

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fresh-install-defaults | 3 | 0 | 114 | 43.8 | 0 |  | 0 | 0 | 3 | 0 |
| gemini-flag-and-dispatch | 4 | 0 | 372 | 113.2 | 0 |  | 0 | 0 | 4 | 0 |
| gemini-mcp-and-multi-repo | 7 | 0 | 533 | 209.8 | 0 |  | 0 | 0 | 5 | 2 |
| gemini-sdk-session | 38 | 0 | 1298 | 1212.7 | 0 |  | 13 | 1 | 7 | 17 |
| github-group-in-picker | 10 | 0 | 307 | 217.4 | 0 |  | 0 | 1 | 1 | 8 |
| github-kind-mapping-whats-new | 1 | 0 | 47 | 28.1 | 0 |  | 0 | 0 | 1 | 0 |
| goal-accept-objective | 4 | 0 | 317 | 87.6 | 0 |  | 0 | 2 | 0 | 2 |
| goal-amendment-downgrade | 2 | 0 | 268 | 66.8 | 0 |  | 0 | 0 | 1 | 1 |
| grill-first | 6 | 0 | 388 | 129.8 | 0 |  | 0 | 2 | 3 | 1 |
| guidance-matching-flag | 1 | 0 | 66 | 17.9 | 0 |  | 0 | 0 | 0 | 1 |
| guidance-setup-review | 1 | 0 | 288 | 23.1 | 0 |  | 0 | 0 | 1 | 0 |
| guided-dispatch | 31 | 0 | 1111 | 446.4 | 0 |  | 0 | 1 | 1 | 29 |
| harness-defaults-propagate | 6 | 0 | 338 | 94.6 | 0 | A1 | 0 | 3 | 1 | 0 |
| harness-model-select-fit | 2 | 0 | 114 | 31.1 | 0 |  | 0 | 0 | 0 | 2 |
| harness-terminal-picker | 1 | 0 | 145 | 17.4 | 0 |  | 0 | 1 | 0 | 0 |
| headless-follow-any-task | 1 | 0 | 63 | 39 | 0 |  | 0 | 0 | 1 | 0 |
| headless-mode-extras | 1 | 0 | 46 | 20.2 | 0 |  | 0 | 0 | 1 | 0 |
| headless-mode-flag | 1 | 0 | 65 | 23.3 | 0 |  | 0 | 0 | 1 | 0 |
| headless-pane-surfaces | 3 | 0 | 439 | 47.6 | 0 |  | 0 | 0 | 2 | 1 |
| headless-rebind-card | 1 | 0 | 76 | 37.1 | 0 |  | 0 | 0 | 1 | 0 |
| headless-setup-menu | 6 | 0 | 274 | 119.3 | 0 |  | 0 | 1 | 2 | 3 |
| headless-workflow-fixes-pane | 6 | 0 | 365 | 245.7 | 0 |  | 0 | 0 | 5 | 1 |
| herdr-desktop-backend | 3 | 3 | 166 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| herdr-desktop-preview | 3 | 0 | 94 | 58.2 | 0 |  | 0 | 0 | 1 | 2 |
| herdr-multiplexer | 6 | 0 | 421 | 140.2 | 0 |  | 2 | 0 | 1 | 3 |
| idle-stalled | 5 | 0 | 350 | 510 | 0 |  | 0 | 1 | 4 | 0 |
| idle-stalled-actions | 3 | 0 | 487 | 165.8 | 0 |  | 0 | 3 | 0 | 0 |
| inbox-cmd-enter-visual | 6 | 0 | 167 | 98.7 | 0 |  | 6 | 0 | 0 | 0 |
| inbox-daemon-figures | 1 | 0 | 147 | 78 | 0 |  | 0 | 0 | 1 | 0 |
| inbox-decision-forms | 7 | 0 | 1463 | 122.6 | 0 |  | 0 | 0 | 3 | 4 |
| inbox-default-on | 2 | 0 | 148 | 48.4 | 0 |  | 0 | 0 | 1 | 1 |
| inbox-display-name | 3 | 0 | 281 | 53.8 | 0 |  | 0 | 0 | 3 | 0 |
| inbox-ensemble-cmd-enter | 2 | 0 | 64 | 40.6 | 0 |  | 2 | 0 | 0 | 0 |
| inbox-external-links | 1 | 0 | 459 | 36 | 0 |  | 0 | 1 | 0 | 0 |
| inbox-launch-failures | 2 | 0 | 185 | 45.4 | 0 |  | 0 | 0 | 2 | 0 |
| inbox-notifications | 13 | 0 | 931 | 363.4 | 1 |  | 0 | 4 | 4 | 5 |
| inbox-nudge-working | 2 | 0 | 249 | 119.5 | 0 |  | 0 | 0 | 2 | 0 |
| inbox-pane-checkbox-cmd-enter | 2 | 0 | 120 | 36.8 | 0 |  | 2 | 0 | 0 | 0 |
| inbox-reply-cmd-enter | 14 | 0 | 481 | 258.7 | 0 |  | 4 | 5 | 3 | 2 |
| inbox-reply-cmd-enter-voice | 1 | 0 | 96 | 66 | 0 |  | 0 | 0 | 0 | 1 |
| inbox-report-mark-read-default | 4 | 0 | 249 | 59.3 | 0 |  | 0 | 2 | 1 | 1 |
| inbox-rules | 5 | 0 | 529 | 126.6 | 0 |  | 0 | 0 | 1 | 4 |
| inbox-session-names | 2 | 0 | 255 | 37 | 0 |  | 0 | 0 | 0 | 2 |
| inbox-settings-hub | 10 | 0 | 281 | 143.1 | 0 |  | 0 | 2 | 1 | 7 |
| inbox-snooze-read-waits-for-flags | 2 | 0 | 57 | 24.9 | 0 |  | 0 | 0 | 0 | 2 |
| inbox-split | 3 | 0 | 454 | 65.6 | 0 |  | 0 | 0 | 1 | 2 |
| inbox-split-standing-approval | 1 | 0 | 99 | 19 | 0 |  | 0 | 0 | 0 | 1 |
| inbox-stuck | 2 | 0 | 260 | 198 | 0 |  | 0 | 1 | 1 | 0 |
| inbox-stuck-actions | 1 | 0 | 179 | 39.7 | 0 |  | 0 | 1 | 0 | 0 |
| inbox-stuck-primaries-cmd-enter | 3 | 0 | 148 | 61.5 | 0 |  | 0 | 1 | 0 | 2 |

### inbox-submit-moves-on to mcp-work-stream-move

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| inbox-submit-moves-on | 3 | 0 | 205 | 51.4 | 0 |  | 0 | 0 | 1 | 2 |
| inbox-title-bar | 10 | 0 | 896 | 260.5 | 0 |  | 0 | 2 | 1 | 7 |
| inbox-whats-new | 1 | 0 | 73 | 17.1 | 0 |  | 0 | 0 | 1 | 0 |
| inbox-workflow-alerts | 1 | 0 | 39 | 16.3 | 0 |  | 0 | 0 | 1 | 0 |
| inbox-workflow-runs | 24 | 0 | 1177 | 877.8 | 3 |  | 2 | 4 | 14 | 4 |
| inbox-worktree-cleanup | 24 | 0 | 1888 | 951.8 | 0 |  | 6 | 10 | 5 | 3 |
| inspector-brief-location | 2 | 0 | 150 | 19.9 | 0 |  | 0 | 0 | 1 | 1 |
| inspector-defaults | 2 | 0 | 72 | 43.3 | 0 |  | 0 | 1 | 1 | 0 |
| inspector-findings | 9 | 0 | 517 | 135.1 | 0 |  | 0 | 2 | 1 | 6 |
| inspector-resolve-findings | 3 | 0 | 229 | 32.2 | 0 |  | 0 | 0 | 0 | 3 |
| inspector-review-recovery | 1 | 0 | 33 | 14.8 | 0 |  | 0 | 0 | 1 | 0 |
| intent-carry-over | 2 | 0 | 176 | 46.3 | 0 |  | 0 | 0 | 1 | 1 |
| intent-changes-ledger | 3 | 0 | 197 | 39.9 | 0 |  | 0 | 1 | 1 | 1 |
| intent-conformance-judge | 1 | 0 | 46 | 13.9 | 0 |  | 0 | 0 | 0 | 1 |
| intent-contextual-help | 2 | 0 | 209 | 42.4 | 0 |  | 0 | 0 | 0 | 2 |
| intent-foreman-mismatch | 2 | 0 | 181 | 65.2 | 0 |  | 0 | 0 | 0 | 2 |
| intent-noop-card-withdrawal | 1 | 0 | 101 | 25.1 | 0 |  | 0 | 0 | 1 | 0 |
| intent-proposal-card | 1 | 0 | 112 | 24.6 | 0 |  | 0 | 0 | 1 | 0 |
| intent-proposal-card-markdown | 18 | 0 | 583 | 351 | 0 |  | 0 | 0 | 1 | 17 |
| intent-run-adoption | 1 | 0 | 184 | 43.5 | 0 |  | 0 | 0 | 1 | 0 |
| intent-stop-asking | 1 | 0 | 74 | 26.4 | 0 |  | 0 | 0 | 1 | 0 |
| intent-tab-edit | 5 | 0 | 423 | 122.3 | 0 |  | 0 | 2 | 0 | 3 |
| keep-awake | 5 | 0 | 370 | 110.9 | 0 |  | 0 | 0 | 0 | 5 |
| kind-workflow-defaults | 12 | 0 | 438 | 189.9 | 0 |  | 0 | 1 | 4 | 7 |
| launcher-run-after-start | 1 | 0 | 68 | 19.7 | 0 |  | 0 | 0 | 1 | 0 |
| lease-owned-slot-state | 8 | 0 | 353 | 238.5 | 0 |  | 0 | 0 | 6 | 2 |
| library | 14 | 0 | 624 | 186.3 | 0 |  | 0 | 0 | 2 | 12 |
| library-asset-usage | 4 | 0 | 198 | 62.4 | 0 |  | 0 | 0 | 1 | 3 |
| library-commands | 16 | 0 | 974 | 234.5 | 0 |  | 0 | 2 | 4 | 10 |
| library-exit | 11 | 0 | 381 | 149.2 | 0 |  | 0 | 1 | 0 | 10 |
| library-tour | 9 | 0 | 805 | 222.9 | 0 |  | 0 | 0 | 1 | 8 |
| line-blocked-phase-vocabulary | 3 | 0 | 484 | 46.6 | 0 |  | 0 | 0 | 0 | 3 |
| line-density | 7 | 0 | 630 | 86.7 | 0 |  | 0 | 0 | 7 | 0 |
| line-dock-console | 2 | 0 | 233 | 32.8 | 0 |  | 0 | 0 | 1 | 1 |
| line-drawers | 23 | 0 | 1810 | 349.6 | 0 |  | 0 | 6 | 3 | 14 |
| line-review-parked-run | 4 | 0 | 513 | 139.1 | 0 |  | 0 | 0 | 1 | 3 |
| line-strip | 2 | 0 | 179 | 17 | 0 | B7 | 0 | 0 | 0 | 0 |
| live-duration | 2 | 0 | 71 | 33.7 | 0 |  | 0 | 0 | 2 | 0 |
| live-duration-desktop | 2 | 2 | 103 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| live-duration-whats-new | 1 | 0 | 47 | 25.9 | 0 |  | 0 | 0 | 1 | 0 |
| local-inspector | 19 | 0 | 639 | 777.3 | 0 |  | 4 | 0 | 7 | 8 |
| local-inspector-gemini-diagnostics | 8 | 0 | 368 | 216.9 | 0 |  | 2 | 0 | 5 | 1 |
| local-inspector-opt-in | 1 | 0 | 85 | 22.9 | 0 |  | 0 | 0 | 1 | 0 |
| local-inspector-status | 4 | 0 | 404 | 101.4 | 0 |  | 0 | 0 | 2 | 2 |
| local-review-gate | 14 | 0 | 703 | 848.8 | 1 |  | 4 | 0 | 3 | 7 |
| macos-terminal-preview | 1 | 0 | 47 | 13.6 | 0 |  | 0 | 0 | 0 | 1 |
| managed-episodes | 15 | 0 | 1060 | 542.6 | 2 |  | 6 | 5 | 4 | 0 |
| managed-return | 6 | 0 | 354 | 238.1 | 0 |  | 0 | 2 | 4 | 0 |
| markdown-questions | 6 | 0 | 329 | 116.3 | 0 |  | 0 | 0 | 0 | 6 |
| mcp-work-stream-move | 1 | 0 | 80 | 16.9 | 0 |  | 0 | 0 | 1 | 0 |

### mctl-open-link to plan-form-remind-later

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mctl-open-link | 4 | 0 | 103 | 55 | 0 |  | 0 | 0 | 0 | 4 |
| menu-option-tooltip | 6 | 0 | 341 | 104.8 | 0 |  | 0 | 0 | 0 | 6 |
| mermaid-skin-change | 1 | 0 | 158 | 23.5 | 0 |  | 0 | 1 | 0 | 0 |
| message-delivery-policy | 4 | 0 | 132 | 141.3 | 0 |  | 2 | 0 | 0 | 2 |
| mission-after-work-workflow | 20 | 0 | 536 | 214.7 | 1 | D6 | 5 | 3 | 0 | 6 |
| mission-archive-delete | 4 | 0 | 358 | 57.6 | 0 |  | 0 | 2 | 2 | 0 |
| mission-chat-kind | 4 | 0 | 316 | 67.1 | 0 |  | 0 | 1 | 3 | 0 |
| mission-completion-policy | 3 | 0 | 219 | 31.7 | 0 |  | 0 | 1 | 0 | 2 |
| mission-run-closes-its-session | 6 | 0 | 474 | 176.5 | 0 |  | 2 | 0 | 4 | 0 |
| modal-content-inset | 2 | 0 | 115 | 24.2 | 0 |  | 0 | 0 | 0 | 2 |
| model-chip-sdk | 4 | 0 | 228 | 134.9 | 0 |  | 3 | 1 | 0 | 0 |
| model-continuity | 2 | 0 | 91 | 55.6 | 0 |  | 2 | 0 | 0 | 0 |
| model-pricing | 1 | 0 | 63 | 14.8 | 0 |  | 0 | 0 | 1 | 0 |
| multi-repo-dispatch | 9 | 0 | 344 | 102.6 | 0 |  | 2 | 1 | 0 | 6 |
| multi-repo-pull-requests | 4 | 0 | 430 | 61.4 | 0 |  | 0 | 0 | 1 | 3 |
| multi-repo-workflow-runs | 3 | 0 | 450 | 68.1 | 0 |  | 0 | 0 | 3 | 0 |
| multiline-textarea | 1 | 0 | 131 | 14.4 | 0 |  | 0 | 0 | 0 | 1 |
| multiple-scout-reports | 1 | 0 | 201 | 24.9 | 0 |  | 0 | 1 | 0 | 0 |
| native-worktree-dispatch | 1 | 0 | 214 | 31.8 | 0 |  | 0 | 0 | 0 | 1 |
| no-mistakes-review-stages | 4 | 0 | 216 | 40 | 0 |  | 3 | 0 | 0 | 1 |
| notification-sound | 14 | 0 | 433 | 198 | 0 |  | 12 | 0 | 2 | 0 |
| operator-name | 12 | 0 | 343 | 164.5 | 0 |  | 7 | 4 | 0 | 1 |
| orca-authoring-pages | 5 | 0 | 1516 | 139.4 | 1 |  | 0 | 3 | 1 | 1 |
| orca-fleet-chrome | 2 | 0 | 512 | 51.9 | 0 |  | 0 | 0 | 1 | 1 |
| orca-overlays | 5 | 0 | 1183 | 135.3 | 0 |  | 0 | 0 | 1 | 4 |
| orca-settings-companions | 4 | 0 | 437 | 76.6 | 0 |  | 0 | 0 | 1 | 3 |
| outcome-ledger | 1 | 0 | 95 | 15.5 | 0 |  | 0 | 0 | 1 | 0 |
| overlay-backdrop-dismiss | 5 | 0 | 209 | 68.3 | 0 |  | 2 | 0 | 0 | 3 |
| overlay-escape-ownership | 1 | 0 | 88 | 15.1 | 0 |  | 0 | 0 | 0 | 1 |
| owned-integrations | 2 | 0 | 104 | 26.2 | 0 |  | 0 | 0 | 0 | 2 |
| palette | 8 | 0 | 423 | 100.5 | 0 |  | 0 | 0 | 0 | 8 |
| persona-import-provenance | 4 | 0 | 259 | 52 | 0 |  | 0 | 0 | 0 | 4 |
| persona-rail | 6 | 0 | 289 | 74.3 | 0 |  | 2 | 0 | 0 | 4 |
| pi-bedrock-managed-runtime | 1 | 0 | 286 | 44 | 0 |  | 0 | 0 | 0 | 1 |
| pi-cost-and-queue | 1 | 0 | 57 | 22.6 | 0 |  | 0 | 1 | 0 | 0 |
| pi-extension | 1 | 0 | 133 | 28 | 0 |  | 0 | 0 | 1 | 0 |
| pi-extension-setup | 6 | 0 | 253 | 155.1 | 0 |  | 0 | 0 | 2 | 4 |
| pi-interrupt-conversation | 3 | 0 | 105 | 104.7 | 0 |  | 2 | 0 | 1 | 0 |
| pi-interrupt-herdr | 2 | 2 | 179 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| pi-interrupt-terminal | 1 | 0 | 105 | 30.3 | 0 |  | 0 | 0 | 1 | 0 |
| pi-model-catalog | 4 | 0 | 250 | 86.6 | 0 |  | 0 | 0 | 3 | 1 |
| pi-oauth-failure | 1 | 0 | 58 | 35.2 | 0 |  | 0 | 0 | 1 | 0 |
| pi-observed-activity | 1 | 0 | 161 | 25 | 0 |  | 0 | 0 | 1 | 0 |
| pi-sdk-runtime-readiness | 4 | 0 | 118 | 78.3 | 0 |  | 0 | 2 | 0 | 2 |
| pi-structured-interaction | 5 | 0 | 249 | 182.1 | 0 |  | 0 | 1 | 4 | 0 |
| pipeline-controls | 11 | 11 | 707 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| pipeline-provider-readiness | 4 | 4 | 408 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| plan-contract | 9 | 0 | 356 | 177.4 | 1 |  | 6 | 0 | 3 | 0 |
| plan-decision-notes | 3 | 0 | 248 | 55.5 | 0 |  | 0 | 0 | 0 | 3 |
| plan-form-remind-later | 3 | 0 | 475 | 63.7 | 0 |  | 0 | 0 | 0 | 3 |

### plan-kind to residents-drawer-answer

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plan-kind | 10 | 0 | 438 | 131 | 0 | B2,B3,C3 | 0 | 0 | 1 | 3 |
| plan-mockup-links | 16 | 0 | 741 | 367.3 | 1 | D5 | 2 | 6 | 1 | 2 |
| plan-standing-approval | 1 | 0 | 114 | 30.6 | 0 |  | 0 | 0 | 1 | 0 |
| plan-storage | 5 | 0 | 352 | 203.9 | 0 |  | 0 | 4 | 1 | 0 |
| port-forward | 9 | 0 | 152 | 132.5 | 0 |  | 2 | 3 | 0 | 4 |
| pr-branch-update | 5 | 0 | 378 | 112.2 | 0 |  | 2 | 1 | 2 | 0 |
| pr-checks-retried | 7 | 0 | 555 | 141.7 | 0 |  | 0 | 1 | 2 | 4 |
| pr-chip-provenance | 2 | 0 | 190 | 32.5 | 0 |  | 0 | 0 | 1 | 1 |
| preview-sibling-links | 4 | 0 | 228 | 76.7 | 0 | A2 | 0 | 0 | 0 | 2 |
| product-issue-preload | 5 | 5 | 101 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| product-issue-reporting | 26 | 0 | 970 | 461.9 | 0 | C4 | 4 | 5 | 1 | 15 |
| prompt-too-long | 3 | 0 | 173 | 45.2 | 0 |  | 0 | 0 | 2 | 1 |
| pull-request-writing-editor | 47 | 0 | 1132 | 744.9 | 0 | D1 | 4 | 11 | 4 | 3 |
| push-task-to-github | 5 | 0 | 508 | 82 | 0 |  | 0 | 2 | 2 | 1 |
| queued-turn-delivery | 5 | 0 | 249 | 112 | 0 |  | 4 | 0 | 0 | 1 |
| queued-turn-held-by-review | 2 | 0 | 229 | 53.4 | 0 |  | 0 | 0 | 0 | 2 |
| queued-turn-recall | 1 | 0 | 55 | 14.9 | 0 |  | 0 | 0 | 0 | 1 |
| recovery-diffs | 3 | 0 | 200 | 117.3 | 0 |  | 0 | 1 | 2 | 0 |
| remote-control-phone-inbox | 1 | 0 | 198 | 26.8 | 0 |  | 0 | 0 | 0 | 1 |
| remote-control-phone-turn | 1 | 0 | 148 | 23.6 | 0 |  | 0 | 0 | 1 | 0 |
| remote-control-residents | 3 | 0 | 273 | 57.2 | 0 |  | 0 | 0 | 3 | 0 |
| remote-control-session | 5 | 0 | 348 | 102.8 | 0 |  | 0 | 0 | 3 | 2 |
| repo-picker-names | 3 | 0 | 161 | 33.9 | 0 |  | 0 | 0 | 0 | 3 |
| repo-setup-flag | 2 | 0 | 171 | 50.1 | 0 |  | 0 | 0 | 2 | 0 |
| repo-setup-nudge | 27 | 0 | 946 | 463.3 | 1 | B1 | 0 | 13 | 4 | 8 |
| report-briefs | 2 | 0 | 256 | 41.4 | 0 |  | 0 | 0 | 1 | 1 |
| report-markdown | 1 | 0 | 59 | 17.6 | 0 |  | 0 | 0 | 1 | 0 |
| reports-document | 7 | 0 | 586 | 116.2 | 0 |  | 0 | 2 | 2 | 3 |
| reports-inbox | 5 | 0 | 324 | 75.6 | 0 |  | 0 | 2 | 3 | 0 |
| reports-noise-controls | 11 | 0 | 651 | 207.1 | 0 |  | 0 | 6 | 0 | 5 |
| reports-reply | 5 | 0 | 411 | 106.6 | 0 |  | 0 | 1 | 4 | 0 |
| request-input-choices | 4 | 0 | 249 | 78.3 | 0 |  | 0 | 0 | 0 | 4 |
| request-input-context | 2 | 0 | 244 | 41.4 | 0 |  | 0 | 0 | 0 | 2 |
| request-input-refusal | 2 | 0 | 76 | 34.8 | 0 |  | 0 | 0 | 0 | 2 |
| request-input-remind-later | 2 | 0 | 235 | 42.2 | 0 |  | 0 | 0 | 1 | 1 |
| request-input-reworded-retry | 3 | 0 | 219 | 121.8 | 0 |  | 0 | 0 | 0 | 3 |
| resident-card-names | 4 | 0 | 380 | 90.2 | 0 |  | 0 | 0 | 4 | 0 |
| resident-model-fallback | 10 | 0 | 455 | 216.1 | 0 |  | 0 | 0 | 9 | 1 |
| residents-active-hours | 4 | 0 | 219 | 68 | 0 |  | 0 | 0 | 4 | 0 |
| residents-auth-expired | 2 | 0 | 135 | 52.2 | 0 |  | 0 | 0 | 1 | 1 |
| residents-builtin | 7 | 0 | 363 | 120.9 | 0 |  | 2 | 0 | 3 | 2 |
| residents-busy-recovery | 3 | 0 | 168 | 46.8 | 0 |  | 0 | 0 | 1 | 2 |
| residents-codex-context | 1 | 0 | 83 | 16.4 | 0 |  | 0 | 0 | 0 | 1 |
| residents-compaction-restatement | 2 | 0 | 120 | 24.1 | 0 |  | 0 | 0 | 0 | 2 |
| residents-crash-recovery | 10 | 0 | 364 | 251.5 | 0 |  | 0 | 0 | 5 | 5 |
| residents-create-persona | 2 | 0 | 99 | 25.1 | 0 |  | 0 | 0 | 0 | 2 |
| residents-dock | 8 | 0 | 659 | 132.8 | 0 |  | 0 | 5 | 1 | 2 |
| residents-dock-card | 2 | 0 | 251 | 31.8 | 0 |  | 0 | 0 | 2 | 0 |
| residents-drawer | 31 | 0 | 1306 | 640.9 | 0 |  | 2 | 4 | 0 | 25 |
| residents-drawer-answer | 4 | 0 | 331 | 61.5 | 0 |  | 0 | 0 | 0 | 4 |

### residents-drawer-board-overflow to session-control-desktop-shell

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| residents-drawer-board-overflow | 1 | 0 | 180 | 24.6 | 0 |  | 0 | 0 | 0 | 1 |
| residents-drawer-compress | 2 | 0 | 265 | 36.5 | 0 |  | 0 | 0 | 0 | 2 |
| residents-drawer-state-color | 2 | 0 | 229 | 30.9 | 0 |  | 0 | 0 | 0 | 2 |
| residents-editor-cards | 1 | 0 | 204 | 22.3 | 0 |  | 0 | 0 | 0 | 1 |
| residents-family-models | 1 | 0 | 143 | 25.8 | 0 |  | 0 | 0 | 1 | 0 |
| residents-foreman-uninvited | 1 | 0 | 102 | 19.7 | 0 |  | 0 | 0 | 0 | 1 |
| residents-gemini | 4 | 0 | 272 | 69.4 | 0 |  | 0 | 0 | 2 | 2 |
| residents-launch | 14 | 0 | 711 | 237.6 | 0 |  | 0 | 3 | 1 | 10 |
| residents-loop | 20 | 0 | 703 | 447.4 | 0 |  | 8 | 1 | 2 | 9 |
| residents-mcp | 8 | 0 | 703 | 136.2 | 0 |  | 0 | 0 | 4 | 4 |
| residents-multi-repo | 8 | 0 | 371 | 120.3 | 0 |  | 0 | 2 | 0 | 6 |
| residents-needs-you | 3 | 0 | 200 | 49.4 | 0 |  | 0 | 0 | 1 | 2 |
| residents-needs-you-rail | 5 | 0 | 367 | 95.3 | 0 |  | 0 | 0 | 0 | 5 |
| residents-no-persona | 1 | 0 | 92 | 16.5 | 0 |  | 0 | 0 | 0 | 1 |
| residents-no-repo | 5 | 0 | 266 | 139.9 | 0 |  | 5 | 0 | 0 | 0 |
| residents-on-call | 3 | 0 | 185 | 66.4 | 0 |  | 0 | 0 | 0 | 3 |
| residents-persona-link | 1 | 0 | 52 | 13.3 | 0 |  | 0 | 0 | 0 | 1 |
| residents-plugin-availability | 2 | 0 | 99 | 31.6 | 0 |  | 2 | 0 | 0 | 0 |
| residents-retro | 1 | 0 | 176 | 26.7 | 0 |  | 0 | 0 | 0 | 1 |
| residents-session-control | 8 | 5 | 510 | 63.1 | 0 |  | 0 | 1 | 2 | 0 |
| residents-settings | 2 | 0 | 188 | 43.2 | 0 |  | 0 | 0 | 2 | 0 |
| residents-sidekick | 6 | 0 | 366 | 107.3 | 0 |  | 0 | 0 | 4 | 2 |
| residents-skills | 6 | 0 | 227 | 94.8 | 0 |  | 0 | 0 | 0 | 6 |
| residents-skills-review | 5 | 0 | 155 | 86.2 | 0 |  | 0 | 1 | 3 | 1 |
| residents-spend | 17 | 0 | 271 | 232.2 | 0 | D2 | 4 | 0 | 2 | 0 |
| residents-state | 7 | 0 | 279 | 88.2 | 0 |  | 2 | 3 | 0 | 2 |
| residents-tour | 12 | 0 | 901 | 228 | 0 |  | 0 | 3 | 5 | 4 |
| retro-offer | 5 | 0 | 619 | 105.4 | 0 |  | 0 | 0 | 3 | 2 |
| review-answers-in-conversation | 7 | 0 | 386 | 120.2 | 0 |  | 0 | 0 | 1 | 6 |
| review-chat-about-it | 9 | 0 | 496 | 160.7 | 0 |  | 0 | 1 | 1 | 7 |
| review-draft-retained | 8 | 0 | 493 | 184.1 | 0 |  | 0 | 1 | 2 | 5 |
| review-duplicate-ask | 3 | 0 | 204 | 63.2 | 0 |  | 0 | 0 | 0 | 3 |
| review-option-no-tooltip | 3 | 0 | 252 | 65.3 | 0 |  | 0 | 0 | 0 | 3 |
| review-presets | 5 | 0 | 107 | 68.3 | 0 |  | 3 | 0 | 1 | 1 |
| review-shortcut | 8 | 0 | 371 | 175.1 | 0 |  | 2 | 0 | 1 | 5 |
| route-once | 2 | 0 | 119 | 27 | 0 |  | 0 | 0 | 2 | 0 |
| runs-pipelines-tab | 6 | 6 | 484 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| runs-workflows-unchanged | 2 | 1 | 285 | 21.1 | 0 |  | 0 | 0 | 0 | 1 |
| scout-after-work-default | 5 | 0 | 222 | 66.6 | 0 | B4,B5 | 0 | 1 | 0 | 0 |
| scout-archive | 12 | 0 | 1044 | 202.7 | 0 |  | 0 | 0 | 5 | 7 |
| sdk-idle-restore | 3 | 0 | 225 | 90 | 0 |  | 0 | 0 | 2 | 1 |
| sdk-model-restore | 4 | 0 | 87 | 113.8 | 0 |  | 4 | 0 | 0 | 0 |
| sdk-startup-bootstrap | 1 | 0 | 158 | 34.9 | 0 |  | 0 | 0 | 0 | 1 |
| sdk-task-asks-through-request-input | 1 | 0 | 95 | 21.3 | 0 |  | 0 | 0 | 0 | 1 |
| sdk-terminal-handoff | 11 | 0 | 594 | 294.5 | 0 |  | 4 | 1 | 6 | 0 |
| see-work-tour | 4 | 0 | 519 | 102.8 | 0 |  | 0 | 2 | 0 | 2 |
| session-awaiting | 3 | 0 | 284 | 91.6 | 0 |  | 0 | 0 | 2 | 1 |
| session-blocker | 3 | 0 | 464 | 77.6 | 0 |  | 0 | 1 | 1 | 1 |
| session-control | 2 | 1 | 233 | 11 | 0 |  | 0 | 0 | 1 | 0 |
| session-control-desktop-shell | 2 | 2 | 221 | 0 | 0 |  | 0 | 0 | 0 | 0 |

### session-control-requests to setup-multiplexer-terminal

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| session-control-requests | 2 | 1 | 192 | 14.5 | 0 |  | 0 | 1 | 0 | 0 |
| session-driven-by-engine | 5 | 5 | 500 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| session-history-cards | 5 | 0 | 217 | 95.1 | 0 |  | 2 | 2 | 1 | 0 |
| session-interrupt | 3 | 0 | 331 | 63.3 | 0 |  | 0 | 1 | 0 | 2 |
| session-interrupt-terminal | 1 | 0 | 188 | 13 | 0 |  | 0 | 0 | 0 | 1 |
| session-kill-tmux | 2 | 0 | 94 | 51.3 | 0 |  | 2 | 0 | 0 | 0 |
| session-names-its-bound-workflow | 7 | 0 | 571 | 136.5 | 0 |  | 0 | 1 | 1 | 5 |
| session-pause | 7 | 0 | 439 | 161.2 | 0 |  | 0 | 0 | 4 | 3 |
| session-rail-fold | 7 | 0 | 380 | 192.9 | 0 |  | 0 | 0 | 0 | 7 |
| session-rail-resize | 2 | 0 | 282 | 74.3 | 0 |  | 0 | 0 | 0 | 2 |
| session-rename | 4 | 0 | 195 | 87.4 | 0 |  | 0 | 0 | 0 | 4 |
| session-scoped-skills | 6 | 0 | 190 | 101 | 0 |  | 4 | 0 | 0 | 2 |
| session-scoped-skills-pi-gemini | 5 | 0 | 243 | 100.7 | 0 |  | 0 | 0 | 0 | 5 |
| session-settings | 13 | 1 | 662 | 169.1 | 0 |  | 0 | 8 | 4 | 0 |
| session-spend | 3 | 0 | 251 | 36.3 | 0 |  | 0 | 0 | 1 | 2 |
| sessionless-tasks | 5 | 0 | 277 | 88.6 | 0 |  | 0 | 2 | 2 | 1 |
| settings-background-job-providers | 5 | 0 | 265 | 49.9 | 0 |  | 0 | 0 | 2 | 3 |
| settings-background-reasoning-effort | 1 | 0 | 74 | 13.2 | 0 |  | 0 | 0 | 1 | 0 |
| settings-backup-restore | 1 | 0 | 384 | 15 | 0 |  | 0 | 0 | 1 | 0 |
| settings-conductor | 21 | 21 | 1020 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| settings-conversation-picker | 3 | 0 | 184 | 29 | 0 |  | 0 | 0 | 2 | 1 |
| settings-dispatch-home | 4 | 0 | 230 | 44.8 | 0 | B8 | 0 | 0 | 0 | 2 |
| settings-foreman-inspector-models | 11 | 0 | 427 | 116.4 | 0 |  | 0 | 0 | 6 | 5 |
| settings-idle-band | 1 | 0 | 45 | 10.8 | 0 |  | 0 | 0 | 0 | 1 |
| settings-ledger-pagination | 7 | 0 | 373 | 64.5 | 0 |  | 0 | 0 | 0 | 7 |
| settings-models-gemini | 1 | 0 | 256 | 22.2 | 0 |  | 0 | 0 | 1 | 0 |
| settings-repository-index | 6 | 0 | 234 | 88.2 | 0 |  | 0 | 1 | 0 | 5 |
| settings-skins | 6 | 0 | 752 | 92.6 | 0 |  | 0 | 1 | 2 | 3 |
| settings-standing-instructions | 13 | 0 | 805 | 222 | 0 |  | 0 | 1 | 6 | 6 |
| settings-task-kind-defaults | 5 | 0 | 265 | 57.4 | 0 |  | 0 | 0 | 0 | 5 |
| settings-task-source-delete | 2 | 0 | 76 | 33.2 | 0 |  | 2 | 0 | 0 | 0 |
| settings-task-source-repository-hint | 1 | 0 | 130 | 21.6 | 0 |  | 0 | 0 | 0 | 1 |
| settings-task-source-sso-refusal | 1 | 0 | 82 | 13.6 | 0 |  | 0 | 0 | 0 | 1 |
| settings-task-sources-jira | 10 | 0 | 890 | 135.8 | 0 |  | 0 | 5 | 5 | 0 |
| settings-voice-routing-model | 1 | 0 | 123 | 15.5 | 0 |  | 0 | 0 | 1 | 0 |
| settings-workflows-layout | 13 | 0 | 727 | 273.3 | 0 |  | 2 | 5 | 5 | 1 |
| settings-worktrees | 20 | 0 | 1536 | 944.8 | 0 |  | 2 | 5 | 13 | 0 |
| setup-acli | 2 | 0 | 154 | 36.2 | 0 |  | 0 | 0 | 1 | 1 |
| setup-antigravity | 1 | 0 | 106 | 20.2 | 0 |  | 0 | 0 | 1 | 0 |
| setup-banner-and-tour | 3 | 0 | 268 | 83.8 | 0 |  | 0 | 0 | 0 | 3 |
| setup-cmux-control | 6 | 0 | 220 | 87.1 | 0 |  | 2 | 1 | 0 | 3 |
| setup-factory-droid | 3 | 0 | 81 | 46.3 | 0 |  | 2 | 0 | 1 | 0 |
| setup-family-rail | 4 | 0 | 136 | 56.7 | 0 |  | 0 | 0 | 1 | 3 |
| setup-gh-auth | 1 | 0 | 54 | 16.4 | 0 |  | 0 | 0 | 0 | 1 |
| setup-herdr-server | 3 | 0 | 149 | 46.7 | 0 |  | 0 | 1 | 0 | 2 |
| setup-hooks-missing-event | 5 | 0 | 289 | 86.7 | 0 |  | 0 | 1 | 0 | 4 |
| setup-install-defaults | 7 | 0 | 273 | 106.8 | 0 |  | 0 | 3 | 0 | 4 |
| setup-install-terminal | 5 | 2 | 214 | 41.1 | 0 |  | 0 | 2 | 0 | 1 |
| setup-mcp-trust | 9 | 0 | 445 | 199.6 | 0 |  | 2 | 1 | 1 | 5 |
| setup-multiplexer-terminal | 6 | 0 | 427 | 98.7 | 0 |  | 0 | 6 | 0 | 0 |

### setup-node-runtime to topbar-customization

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| setup-node-runtime | 5 | 0 | 111 | 84 | 0 |  | 3 | 0 | 1 | 1 |
| setup-panel | 8 | 0 | 247 | 105.3 | 0 |  | 0 | 3 | 0 | 5 |
| setup-sign-ins | 4 | 0 | 251 | 69.1 | 0 |  | 0 | 1 | 1 | 2 |
| setup-tours | 2 | 0 | 167 | 51.8 | 0 |  | 0 | 0 | 0 | 2 |
| shaper-sign-in | 17 | 0 | 1211 | 282.4 | 0 |  | 0 | 13 | 4 | 0 |
| shaper-sign-in-callback | 1 | 0 | 70 | 13.2 | 0 |  | 0 | 0 | 1 | 0 |
| ship-log | 5 | 0 | 429 | 66 | 0 |  | 0 | 3 | 0 | 2 |
| shipping-coderabbit-followup | 5 | 0 | 209 | 173.9 | 0 |  | 2 | 1 | 2 | 0 |
| shipping-stacking | 14 | 0 | 952 | 342.8 | 1 |  | 0 | 0 | 9 | 5 |
| skills-default | 3 | 0 | 162 | 90.1 | 0 |  | 2 | 0 | 1 | 0 |
| skills-global-install | 4 | 0 | 221 | 81.7 | 0 |  | 0 | 0 | 4 | 0 |
| slop-filter | 1 | 0 | 61 | 11.7 | 0 |  | 0 | 0 | 0 | 1 |
| spoken-answer-adapters | 6 | 0 | 126 | 91.4 | 0 |  | 6 | 0 | 0 | 0 |
| spoken-replies-sections | 7 | 0 | 249 | 101.8 | 0 |  | 0 | 0 | 0 | 7 |
| steered-message-receipt | 5 | 0 | 238 | 147.5 | 0 |  | 0 | 0 | 1 | 4 |
| storage | 56 | 0 | 2076 | 1705.4 | 0 | E1,E2 | 12 | 6 | 21 | 7 |
| storage-clock-step | 1 | 0 | 42 | 12.9 | 0 |  | 0 | 0 | 1 | 0 |
| swept-sub-issue-parent | 1 | 0 | 97 | 15.6 | 0 |  | 0 | 0 | 1 | 0 |
| switchable-route | 1 | 0 | 75 | 2.3 | 0 |  | 0 | 0 | 1 | 0 |
| task-claim-stop | 2 | 0 | 182 | 48 | 0 |  | 0 | 0 | 1 | 1 |
| task-hibernation | 3 | 0 | 316 | 70.8 | 0 |  | 0 | 1 | 1 | 1 |
| task-kind-agent-inheritance | 2 | 0 | 183 | 25.4 | 0 |  | 0 | 0 | 1 | 1 |
| task-kind-visibility | 5 | 0 | 338 | 118 | 0 |  | 0 | 0 | 0 | 5 |
| task-plan-storage | 7 | 0 | 230 | 130.6 | 0 |  | 6 | 0 | 1 | 0 |
| task-return-to-backlog | 4 | 0 | 290 | 79.2 | 0 |  | 0 | 1 | 3 | 0 |
| task-shaping | 13 | 0 | 857 | 383.3 | 0 |  | 0 | 2 | 5 | 6 |
| task-shaping-flag | 1 | 0 | 43 | 17.1 | 0 |  | 0 | 0 | 1 | 0 |
| task-shaping-folder | 5 | 0 | 352 | 87.4 | 0 |  | 0 | 0 | 5 | 0 |
| task-shaping-multi-repo | 6 | 0 | 408 | 114.3 | 0 |  | 0 | 0 | 6 | 0 |
| task-shaping-route | 4 | 0 | 397 | 92.9 | 0 |  | 0 | 0 | 4 | 0 |
| task-shaping-settings | 50 | 0 | 2476 | 804 | 0 |  | 0 | 41 | 3 | 6 |
| task-shaping-verify | 13 | 0 | 516 | 185.4 | 0 |  | 0 | 5 | 3 | 5 |
| task-shaping-viewer | 11 | 0 | 478 | 261.2 | 0 |  | 0 | 3 | 0 | 8 |
| task-source-relations | 2 | 0 | 133 | 33 | 0 |  | 0 | 0 | 2 | 0 |
| task-source-sync | 15 | 0 | 940 | 318.1 | 0 |  | 0 | 6 | 8 | 1 |
| task-source-writeback | 16 | 0 | 641 | 257 | 0 |  | 6 | 2 | 1 | 7 |
| task-worktree-retention | 4 | 0 | 533 | 191.3 | 0 |  | 0 | 0 | 4 | 0 |
| task-worktree-return | 7 | 0 | 258 | 229.9 | 0 |  | 2 | 0 | 1 | 4 |
| telemetry-dashboards | 9 | 9 | 128 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| telemetry-diagnostics-dashboard | 1 | 1 | 172 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| telemetry-network-wait | 1 | 0 | 108 | 16.7 | 0 |  | 0 | 0 | 1 | 0 |
| telemetry-no-organization | 1 | 0 | 74 | 14.2 | 0 |  | 0 | 0 | 1 | 0 |
| telemetry-organization | 6 | 0 | 474 | 111.4 | 0 |  | 0 | 2 | 4 | 0 |
| telemetry-primary-actions | 4 | 0 | 172 | 119.1 | 0 |  | 0 | 2 | 2 | 0 |
| telemetry-session-attribution | 1 | 0 | 245 | 18.7 | 0 |  | 0 | 0 | 1 | 0 |
| telemetry-settings | 17 | 0 | 795 | 298.9 | 0 | C2 | 0 | 2 | 13 | 1 |
| terminal-queued-retry | 1 | 0 | 93 | 46.4 | 0 |  | 0 | 0 | 1 | 0 |
| terminal-session-name | 4 | 0 | 280 | 130.2 | 0 |  | 0 | 0 | 2 | 2 |
| textarea-resize-handle | 1 | 0 | 98 | 29 | 0 |  | 0 | 0 | 0 | 1 |
| topbar-customization | 4 | 0 | 387 | 82.2 | 0 |  | 0 | 1 | 1 | 2 |

### topbar-one-row to voice-default-on

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| topbar-one-row | 7 | 0 | 561 | 189.4 | 0 |  | 0 | 1 | 1 | 5 |
| tour-engine | 3 | 0 | 222 | 54.1 | 0 |  | 0 | 0 | 0 | 3 |
| tour-picker | 30 | 0 | 512 | 343.7 | 0 |  | 16 | 2 | 2 | 10 |
| trust-add-refresh | 3 | 0 | 168 | 25.9 | 0 |  | 0 | 1 | 0 | 2 |
| trust-batch-add | 7 | 0 | 336 | 107.8 | 0 |  | 5 | 1 | 0 | 1 |
| trust-folders | 40 | 0 | 1711 | 527.7 | 0 |  | 0 | 14 | 0 | 26 |
| trust-matrix-scroll | 1 | 0 | 104 | 13.7 | 0 |  | 0 | 0 | 0 | 1 |
| trust-workflows-grant | 8 | 0 | 394 | 120.5 | 0 | B6 | 0 | 1 | 1 | 4 |
| trusted-folders-defaults | 3 | 0 | 162 | 57.1 | 0 |  | 0 | 0 | 0 | 3 |
| update-background-service | 2 | 0 | 153 | 26.9 | 0 |  | 0 | 0 | 0 | 2 |
| update-banner | 1 | 0 | 314 | 9.3 | 0 |  | 0 | 0 | 0 | 1 |
| update-blocker-progress | 2 | 2 | 173 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| update-dialog-theme | 7 | 0 | 483 | 83.6 | 0 |  | 0 | 0 | 0 | 7 |
| update-during-workflow | 2 | 2 | 339 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| update-in-place-rollback | 3 | 0 | 217 | 35.7 | 0 |  | 0 | 0 | 0 | 3 |
| update-install-identity | 1 | 0 | 187 | 12.4 | 0 |  | 0 | 0 | 0 | 1 |
| update-launch-preflight | 2 | 0 | 126 | 26.9 | 0 |  | 2 | 0 | 0 | 0 |
| update-node-preflight | 2 | 0 | 45 | 25.8 | 1 |  | 2 | 0 | 0 | 0 |
| update-outcome-dismissal | 2 | 0 | 93 | 26.7 | 0 |  | 2 | 0 | 0 | 0 |
| update-preload | 2 | 2 | 61 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| update-recovery-guidance | 1 | 1 | 78 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| update-relaunch | 5 | 0 | 180 | 64.1 | 0 |  | 2 | 0 | 0 | 3 |
| update-snooze | 1 | 0 | 103 | 21.1 | 0 |  | 0 | 0 | 0 | 1 |
| user-install-migration | 7 | 0 | 265 | 88.7 | 0 |  | 0 | 0 | 0 | 7 |
| voice-always-on-call-sign-style | 1 | 0 | 158 | 24.8 | 0 |  | 0 | 0 | 0 | 1 |
| voice-always-on-reply-queue | 2 | 0 | 79 | 29.4 | 0 |  | 0 | 0 | 2 | 0 |
| voice-answer-card | 11 | 0 | 540 | 216.6 | 0 |  | 3 | 3 | 5 | 0 |
| voice-answer-handoff | 26 | 0 | 839 | 533.8 | 0 |  | 9 | 8 | 8 | 1 |
| voice-answer-length | 20 | 0 | 727 | 589.9 | 0 | E5 | 0 | 0 | 3 | 7 |
| voice-ask-aloud | 7 | 0 | 238 | 130.1 | 0 |  | 0 | 0 | 6 | 1 |
| voice-auto-call-sign | 2 | 0 | 202 | 43.5 | 0 |  | 0 | 0 | 2 | 0 |
| voice-call-auto-mute | 5 | 0 | 197 | 58.5 | 0 | C5 | 0 | 0 | 1 | 1 |
| voice-call-hold | 5 | 0 | 324 | 120.4 | 0 |  | 0 | 2 | 2 | 1 |
| voice-call-mute-setting | 5 | 0 | 361 | 141.4 | 0 |  | 0 | 0 | 5 | 0 |
| voice-call-sign | 9 | 0 | 574 | 173.1 | 0 |  | 0 | 1 | 7 | 1 |
| voice-cancel-window | 2 | 0 | 274 | 70.8 | 0 |  | 0 | 0 | 2 | 0 |
| voice-cancelled-card-dismiss | 4 | 0 | 98 | 77 | 0 |  | 2 | 0 | 0 | 2 |
| voice-candidate-list-scroll | 1 | 0 | 58 | 38 | 0 |  | 0 | 0 | 0 | 1 |
| voice-card-clock-step | 2 | 0 | 47 | 29.5 | 0 |  | 0 | 0 | 2 | 0 |
| voice-card-fill | 11 | 0 | 336 | 177.9 | 0 |  | 0 | 0 | 11 | 0 |
| voice-confirmation-card | 17 | 0 | 597 | 368.7 | 0 |  | 4 | 6 | 4 | 3 |
| voice-confirmation-setting | 23 | 0 | 616 | 434.6 | 1 |  | 13 | 3 | 6 | 1 |
| voice-conversation | 35 | 0 | 1282 | 658.2 | 0 | D4 | 15 | 3 | 8 | 0 |
| voice-conversation-answers | 2 | 0 | 240 | 60.9 | 0 |  | 2 | 0 | 0 | 0 |
| voice-conversation-listener | 3 | 1 | 156 | 35.8 | 0 |  | 2 | 0 | 0 | 0 |
| voice-conversation-routing | 2 | 0 | 144 | 61.3 | 0 |  | 2 | 0 | 0 | 0 |
| voice-conversation-work | 5 | 0 | 185 | 121 | 0 |  | 4 | 0 | 1 | 0 |
| voice-custom-words | 3 | 0 | 285 | 57.3 | 0 |  | 0 | 1 | 1 | 1 |
| voice-decision-key | 60 | 0 | 1630 | 1192.3 | 0 |  | 33 | 19 | 2 | 6 |
| voice-default-on | 2 | 0 | 130 | 43.5 | 0 |  | 0 | 0 | 2 | 0 |

### voice-dictation to voice-spoken-announcements

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| voice-dictation | 20 | 4 | 577 | 187.5 | 0 |  | 9 | 3 | 4 | 0 |
| voice-dictation-handoff | 8 | 6 | 188 | 19.5 | 0 |  | 0 | 0 | 2 | 0 |
| voice-dictation-retract | 6 | 0 | 139 | 2.6 | 0 |  | 0 | 0 | 0 | 6 |
| voice-first-preview-hold | 3 | 2 | 288 | 10.4 | 0 |  | 0 | 0 | 0 | 1 |
| voice-flag-and-settings | 8 | 0 | 583 | 139.2 | 0 |  | 0 | 5 | 2 | 1 |
| voice-focus-command | 10 | 1 | 597 | 157.6 | 0 |  | 0 | 0 | 3 | 6 |
| voice-form-dispatch | 35 | 0 | 1456 | 481.1 | 0 |  | 11 | 2 | 9 | 13 |
| voice-form-inbox | 18 | 0 | 681 | 307.5 | 0 |  | 0 | 3 | 2 | 13 |
| voice-form-navigation | 16 | 0 | 509 | 226.4 | 0 |  | 5 | 1 | 4 | 6 |
| voice-form-submit | 40 | 0 | 1481 | 528.8 | 0 | E6 | 14 | 16 | 3 | 5 |
| voice-heard-log | 4 | 0 | 233 | 81.9 | 0 |  | 0 | 1 | 3 | 0 |
| voice-hold-without-capture | 8 | 0 | 367 | 111.3 | 0 |  | 0 | 0 | 6 | 2 |
| voice-hotkey-setting | 1 | 0 | 206 | 40.1 | 0 |  | 0 | 0 | 1 | 0 |
| voice-inbox-actions | 13 | 0 | 500 | 223.2 | 0 |  | 0 | 3 | 8 | 2 |
| voice-inbox-replies | 4 | 0 | 261 | 151.1 | 0 |  | 0 | 1 | 2 | 1 |
| voice-inbox-replies-answer | 4 | 0 | 206 | 87.6 | 0 |  | 0 | 0 | 3 | 1 |
| voice-indicators | 27 | 0 | 1138 | 484.5 | 0 |  | 8 | 9 | 7 | 3 |
| voice-live-transcript | 8 | 0 | 259 | 142.9 | 0 |  | 4 | 0 | 2 | 2 |
| voice-local-holds | 7 | 0 | 205 | 113.5 | 0 |  | 0 | 0 | 7 | 0 |
| voice-long-capture | 6 | 4 | 115 | 27.4 | 0 |  | 0 | 0 | 2 | 0 |
| voice-mic-mute-playback | 1 | 0 | 177 | 28.2 | 0 |  | 0 | 0 | 1 | 0 |
| voice-model-setup | 15 | 0 | 557 | 204.4 | 0 |  | 0 | 4 | 3 | 8 |
| voice-model-system-trust | 2 | 0 | 98 | 24.7 | 0 |  | 0 | 0 | 0 | 2 |
| voice-notice-dismiss | 7 | 0 | 231 | 86.2 | 0 |  | 2 | 1 | 3 | 1 |
| voice-on-screen-defaults | 2 | 0 | 233 | 41.6 | 0 |  | 0 | 1 | 1 | 0 |
| voice-open-inbox | 3 | 1 | 135 | 35.1 | 0 |  | 0 | 0 | 1 | 1 |
| voice-outcome-cards | 23 | 0 | 705 | 404.5 | 0 |  | 6 | 4 | 9 | 4 |
| voice-overlay-collisions | 3 | 0 | 146 | 96.6 | 0 |  | 3 | 0 | 0 | 0 |
| voice-picker | 16 | 0 | 562 | 386.7 | 1 |  | 0 | 5 | 7 | 4 |
| voice-pill-route | 5 | 0 | 80 | 82.9 | 0 |  | 4 | 0 | 0 | 1 |
| voice-placement | 11 | 0 | 307 | 280.8 | 0 |  | 3 | 1 | 1 | 6 |
| voice-plan-form | 4 | 0 | 187 | 85.4 | 0 |  | 0 | 1 | 3 | 0 |
| voice-practice | 25 | 0 | 1210 | 551.3 | 2 |  | 0 | 5 | 12 | 8 |
| voice-practice-spoken-reply | 1 | 0 | 159 | 30.5 | 0 |  | 0 | 0 | 1 | 0 |
| voice-prefix-recovery | 2 | 1 | 360 | 28.7 | 0 |  | 0 | 0 | 0 | 1 |
| voice-push-to-talk-card-names | 2 | 0 | 242 | 39.3 | 0 |  | 0 | 0 | 0 | 2 |
| voice-push-to-talk-hold | 2 | 2 | 228 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| voice-receipt-dismiss | 7 | 0 | 165 | 110.9 | 0 |  | 2 | 0 | 2 | 3 |
| voice-recently-heard | 9 | 0 | 278 | 135.2 | 0 |  | 4 | 4 | 1 | 0 |
| voice-reference-name | 10 | 0 | 369 | 134.2 | 0 |  | 0 | 0 | 4 | 6 |
| voice-resend | 2 | 1 | 182 | 25 | 0 |  | 0 | 0 | 1 | 0 |
| voice-resend-resident | 4 | 0 | 246 | 149.3 | 0 |  | 0 | 0 | 2 | 2 |
| voice-roster-settings | 2 | 0 | 235 | 41.3 | 0 |  | 0 | 0 | 2 | 0 |
| voice-sample-electron | 1 | 1 | 113 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| voice-say-call-sign | 1 | 0 | 222 | 49 | 0 |  | 0 | 0 | 1 | 0 |
| voice-separator | 11 | 5 | 410 | 142.8 | 0 |  | 0 | 3 | 0 | 3 |
| voice-settings-tabs | 7 | 0 | 355 | 117.6 | 0 |  | 0 | 0 | 1 | 6 |
| voice-speech-log | 1 | 0 | 60 | 13.4 | 0 |  | 0 | 0 | 0 | 1 |
| voice-split-call-sign | 1 | 0 | 38 | 23.2 | 0 |  | 0 | 0 | 1 | 0 |
| voice-spoken-announcements | 49 | 0 | 2800 | 1313.9 | 0 |  | 17 | 8 | 13 | 11 |

### voice-spoken-message to workflow-pipeline-scroll

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| voice-spoken-message | 3 | 0 | 248 | 75.7 | 0 |  | 0 | 0 | 1 | 2 |
| voice-spoken-receipt | 1 | 0 | 203 | 44 | 0 |  | 0 | 0 | 1 | 0 |
| voice-stopped-namesake | 3 | 0 | 71 | 42 | 0 |  | 0 | 0 | 0 | 3 |
| voice-surface-placement | 10 | 0 | 1245 | 225.2 | 1 |  | 0 | 4 | 2 | 4 |
| wezterm-incarnation | 1 | 0 | 77 | 21.2 | 0 |  | 0 | 0 | 1 | 0 |
| whats-new | 20 | 0 | 950 | 411.6 | 0 |  | 2 | 4 | 13 | 1 |
| whats-new-261-upgrade | 3 | 0 | 173 | 65.4 | 0 |  | 0 | 0 | 3 | 0 |
| work-stream-automation | 2 | 0 | 625 | 67.5 | 0 |  | 0 | 0 | 2 | 0 |
| work-stream-complete | 1 | 0 | 439 | 51.6 | 0 |  | 0 | 1 | 0 | 0 |
| work-stream-dispatch | 1 | 0 | 187 | 30.1 | 0 |  | 0 | 0 | 1 | 0 |
| work-stream-filter | 1 | 0 | 336 | 39.8 | 0 |  | 0 | 0 | 1 | 0 |
| work-stream-flag | 1 | 0 | 103 | 26.2 | 0 |  | 0 | 0 | 1 | 0 |
| work-stream-move | 1 | 0 | 214 | 28 | 0 |  | 0 | 1 | 0 | 0 |
| work-stream-reopen | 1 | 0 | 132 | 15.4 | 0 |  | 0 | 0 | 1 | 0 |
| work-unit-id | 2 | 0 | 208 | 39.7 | 0 |  | 0 | 0 | 2 | 0 |
| workflow-attention-line-strip | 1 | 0 | 50 | 16.7 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-auto-trust | 1 | 0 | 35 | 9.8 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-bind-chip-returns | 2 | 0 | 261 | 43.9 | 0 |  | 0 | 0 | 0 | 2 |
| workflow-binding-hydration | 1 | 0 | 204 | 21.9 | 0 |  | 0 | 1 | 0 | 0 |
| workflow-blocked-resubmit | 3 | 0 | 292 | 71 | 0 |  | 0 | 0 | 3 | 0 |
| workflow-builder-validation | 1 | 0 | 111 | 16.5 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-builder-warnings | 4 | 0 | 258 | 59.1 | 0 |  | 0 | 0 | 2 | 2 |
| workflow-capture-failure-reason | 14 | 0 | 803 | 678.4 | 0 |  | 11 | 0 | 1 | 2 |
| workflow-carried-stage | 2 | 0 | 377 | 79 | 0 |  | 0 | 0 | 2 | 0 |
| workflow-check-concurrency | 7 | 0 | 261 | 156.1 | 0 |  | 4 | 0 | 0 | 3 |
| workflow-closed-pr-recheck | 6 | 0 | 764 | 175.8 | 0 |  | 2 | 0 | 4 | 0 |
| workflow-command-misfit | 2 | 0 | 281 | 64.2 | 0 |  | 0 | 0 | 2 | 0 |
| workflow-completion-pane | 4 | 0 | 562 | 83.8 | 0 |  | 0 | 0 | 2 | 2 |
| workflow-decision-service-mode | 12 | 0 | 488 | 172.2 | 0 |  | 2 | 4 | 0 | 6 |
| workflow-duplicate-publication-recovery | 1 | 0 | 230 | 72 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-elapsed-clock | 2 | 0 | 314 | 70.1 | 0 |  | 0 | 0 | 0 | 2 |
| workflow-evidence-pane | 7 | 0 | 598 | 161.9 | 0 |  | 4 | 1 | 1 | 1 |
| workflow-evidence-readiness | 16 | 0 | 1441 | 487.7 | 0 |  | 11 | 1 | 2 | 2 |
| workflow-evidence-reserved-refusal | 1 | 0 | 201 | 20 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-grant-and-parked-repair | 5 | 0 | 476 | 200 | 0 |  | 3 | 0 | 1 | 1 |
| workflow-image-evidence | 3 | 0 | 598 | 100.9 | 0 |  | 0 | 1 | 0 | 2 |
| workflow-inbox-withdrawal | 3 | 0 | 196 | 65.6 | 0 |  | 0 | 0 | 2 | 1 |
| workflow-judge-passes | 12 | 0 | 658 | 265.6 | 0 | C6 | 5 | 0 | 1 | 2 |
| workflow-ladder-members | 1 | 0 | 197 | 18.9 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-mcp-authored-pipeline | 1 | 0 | 85 | 12.4 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-mcp-builder-refresh | 1 | 0 | 111 | 15.6 | 0 |  | 0 | 1 | 0 | 0 |
| workflow-mcp-persona-card | 1 | 0 | 112 | 16 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-mcp-publish-card | 1 | 0 | 135 | 26.7 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-minimap-tokens | 1 | 0 | 136 | 12.5 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-next-move | 5 | 0 | 422 | 117.3 | 0 |  | 0 | 0 | 5 | 0 |
| workflow-operator-decision | 1 | 1 | 215 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| workflow-persona-effort | 5 | 0 | 375 | 90 | 0 |  | 0 | 0 | 2 | 3 |
| workflow-persona-model-overrides | 4 | 0 | 497 | 71.1 | 0 |  | 0 | 0 | 0 | 4 |
| workflow-persona-repository-access | 18 | 0 | 616 | 540.3 | 0 | E3 | 0 | 0 | 0 | 3 |
| workflow-pipeline-scroll | 2 | 0 | 263 | 28.6 | 0 |  | 0 | 0 | 0 | 2 |

### workflow-preflight-setting to worktrees-split-view

| Spec stem | Cases | Skip | Lines | Sec | R | Work | F1 | F2 | F3 | F4 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| workflow-preflight-setting | 1 | 0 | 124 | 29.8 | 0 |  | 0 | 1 | 0 | 0 |
| workflow-provider-token-exhausted | 2 | 0 | 82 | 42 | 0 |  | 2 | 0 | 0 | 0 |
| workflow-pull-request-mismatch | 17 | 0 | 669 | 845.9 | 0 | E4 | 0 | 0 | 0 | 0 |
| workflow-recovery-attribution | 1 | 0 | 20 | 27.5 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-resumption-failure | 2 | 0 | 197 | 39.5 | 0 |  | 0 | 0 | 2 | 0 |
| workflow-resumption-policy | 1 | 0 | 77 | 19.9 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-round-limit-grant | 6 | 0 | 837 | 144.6 | 0 |  | 0 | 0 | 4 | 2 |
| workflow-round-scrubber | 1 | 0 | 418 | 32.9 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-run-again | 2 | 0 | 325 | 55.7 | 0 |  | 0 | 1 | 0 | 1 |
| workflow-run-audit | 5 | 0 | 388 | 89 | 0 |  | 0 | 0 | 0 | 5 |
| workflow-run-blocker-worklist | 3 | 0 | 568 | 80.4 | 0 |  | 0 | 0 | 0 | 3 |
| workflow-run-disable | 2 | 0 | 349 | 50.1 | 0 |  | 0 | 0 | 2 | 0 |
| workflow-run-failing-check | 3 | 0 | 420 | 97.6 | 0 |  | 0 | 1 | 0 | 2 |
| workflow-run-intent-provenance | 3 | 0 | 302 | 64.4 | 0 |  | 0 | 0 | 0 | 3 |
| workflow-run-posture | 1 | 0 | 262 | 72 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-run-record-tabs | 4 | 0 | 552 | 85.2 | 0 |  | 0 | 0 | 0 | 4 |
| workflow-run-reviewer-verdicts | 1 | 0 | 230 | 22.5 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-run-steering | 2 | 0 | 156 | 39.8 | 0 |  | 0 | 0 | 0 | 2 |
| workflow-runs-keyboard | 5 | 0 | 397 | 121.7 | 0 |  | 3 | 1 | 0 | 1 |
| workflow-session-action | 12 | 0 | 699 | 135.8 | 0 |  | 0 | 1 | 9 | 2 |
| workflow-session-action-evidence | 2 | 2 | 475 | 0 | 0 |  | 0 | 0 | 0 | 0 |
| workflow-session-action-restart | 1 | 0 | 172 | 66 | 0 |  | 0 | 0 | 0 | 1 |
| workflow-session-action-run | 5 | 0 | 561 | 141 | 0 |  | 2 | 0 | 3 | 0 |
| workflow-session-action-shutdown-delivery | 2 | 0 | 187 | 76.2 | 0 |  | 0 | 0 | 1 | 1 |
| workflow-session-action-transfer-restart | 1 | 0 | 237 | 84 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-session-lost-recheck | 2 | 0 | 312 | 37.8 | 0 |  | 0 | 0 | 0 | 2 |
| workflow-skipped-status | 1 | 0 | 187 | 26.4 | 0 |  | 0 | 1 | 0 | 0 |
| workflow-spent-check-queue | 1 | 0 | 310 | 36 | 0 |  | 0 | 0 | 1 | 0 |
| workflow-stall-chip | 4 | 0 | 465 | 111.9 | 0 |  | 0 | 2 | 2 | 0 |
| workflow-submit-accepted | 2 | 0 | 226 | 44.7 | 0 |  | 0 | 1 | 0 | 1 |
| workflow-test-evidence-readiness | 3 | 0 | 268 | 66.8 | 0 |  | 0 | 0 | 0 | 3 |
| workflow-unstarted-inbox | 4 | 0 | 567 | 432 | 0 |  | 0 | 0 | 2 | 2 |
| workflow-version-history-scroll | 4 | 0 | 227 | 49 | 0 |  | 2 | 0 | 0 | 2 |
| workflows-tour | 4 | 0 | 539 | 93 | 0 |  | 0 | 0 | 0 | 4 |
| working-indicator | 4 | 0 | 480 | 87.2 | 1 |  | 0 | 0 | 0 | 4 |
| worktree-leftovers | 4 | 0 | 251 | 91.3 | 0 |  | 0 | 0 | 3 | 1 |
| worktrees-split-view | 8 | 0 | 427 | 232.4 | 0 |  | 0 | 3 | 0 | 5 |

