# Comparison register

[Reduction plan and full subset proofs](plan.md) · [Per-file costs and CI runs](inventory.md)

## What qualified as a subset

A survivor must exercise the smaller case under the same relevant starting state and trigger, reach every positive, negative, timing, persistence and accessibility check with at least the same strength, and run wherever the smaller one runs. The setup includes the fixture import, test.use, hooks, feature overrides, browser state, seeded records, fake responses, clock, focus and skipped platforms. Later steps cannot repair a weaker earlier observation. A capture is a separate deliverable. Mere repeated helpers, text, selectors, terminal states or visible clicks never suffice.

## How the search worked

1. At ec551ed535 run `node_modules/.bin/playwright test --config e2e/playwright.config.ts --list --reporter=json`. Walk suites recursively, keep file, line, column, project, title path and id. Join CI rows by file, line and title path, dropping an empty describe prefix on one title. Count retries separately. All 4,146 results matched, including skips. All 737 files mapped to TypeScript call sites. The ten call spellings include 3,652 plain test calls and 18 others.
2. Group by file and declaration line, retaining the actual title lists. Read the callback at that line with TypeScript's parser, including fixture aliases. Record enclosing use/hook locations, local definitions, literal inputs, statements and calls. Screen across files as well as within them. A declaration-level index spans 6,732,615 possible unordered site pairs. There were 3,414 singletons and 256 repeated sites. Repeated sites are not self-matches. Check distinct emitted parameters and branch-specific assertions when considering any generated row.
3. Intersect posting lists for each member of a smaller set. For equal sets report a pair once. A compact statement pass produced 3 pairs. A call pass produced 4. Both remove whitespace and normalize quotes, so preserve original text for review. A separate pass indexed matcher expressions including same-file named helpers up to four calls deep. It yielded 270 pairs across 52 possible shorter sites. A looser variable-name pass yielded 573 pairs. These sets overlap.
4. Independently follow simple variable initializers and destructured page aliases, resolve literal string loops and template selectors, and compare direct matcher targets and expected values plus browser actions. Use the real control names where available. Screen common interactions including click, fill, focus, press, goto, reload, selectOption and route. This gave 155 assertion pairs and **36 action-plus-assertion pairs**. Adding ordinary helper calls excluding evidence functions narrowed the latter to **9**. Loop expansion found the Harnesses case the literal-only pass missed. For manual adjudication restore order, multiplicity, actual helper arguments, scope, negative checks, timeouts, hooks and route behavior. The table below covers all 36.
5. A broader screen used distinct literal, call-name and matcher-ending tokens. Ignore tokens in 500 or more declarations, weight remaining tokens by log(3670 / sites containing token), require weight at least 4, at least 62% token overlap, candidate size at least 75% of filtered source size and weighted containment at least 76%. This nominated 1,561 directed comparisons from 563 sources for triage. High similarity prompted source inspection, never automatic deletion. The only repeated complete title across files was the Ship ledger error. Its two surfaces differ.
6. Recheck the finalists against actual browser actions using the focused command below. Inspect the context trace's expect records for selectors, matcher, expected text and order. The unscoped repository empty state is the negative control. Traces are ephemeral diagnostic data and are not committed.

```sh
npm run build
npm run test:e2e -- --workers=2 --trace=on harness-defaults-propagate.spec.ts:29 harness-defaults-propagate.spec.ts:57 preview-sibling-links.spec.ts:203 preview-sibling-links.spec.ts:216 repo-setup-nudge.spec.ts:131 repo-setup-nudge.spec.ts:150
```

**Limits.** This is a suite-wide static search followed by targeted source and trace checks. There are 8,592,585 possible pairs of registered cases. The search does not prove equivalence or independence for all of them. String normalization can collapse distinct values. A set drops order and frequency. Aliases, imported or dynamic helpers, custom abstractions, asymmetrical control flow, generated values and equivalent but different locators can also hide matches. Many of the 1,561 lexical comparisons remain unadjudicated. I would treat two as a verified floor. Do not delete a third test on these scores. Before implementation rerun discovery, inspect all changed helpers, then validate every new candidate separately.

## The 36 closest action and assertion matches

Numbers are source lines under `e2e/specs/`. A bare number on the right is in the same file. Each listed target was compared with the source. The A1 and A2 tables in the [plan](plan.md) give the setup and individual assertion mappings. A star marks a pair that also survived the helper-call screen.

| Shorter site | Candidate survivor(s) | Verdict and discriminating evidence |
|---|---|---|
| harness-defaults-propagate:29 | 57 * | A1. Identical two combobox values after expanding the label loop. Preserve the optional screenshot. |
| preview-sibling-links:203 | 216 * | A2. Same alpha fixture, same fragment, identical viewport assertion before return. Preserve the optional screenshot. |
| guided-dispatch:425 | 450 * | Keep. Escape with list open is handled by the combobox. The other test focuses Cancel, confirms blur and hidden list before Escape. Same eventual field value and second Escape cannot prove both handlers. |
| dispatch-trust-card:1283 | 1181 * | Keep. Clone after a completed rescan with no new scan versus a held rescan, failed offer refresh and failed first reread. Both eventually see three, but only the former requires press-time discovery on a quiet index. |
| pi-model-catalog:226 | 194 * | Keep. The shim-only launch must survive an unavailable login shell. The other daemon supplies login-shell-only PATH. Identical group labels, probe count and selected model do not test the other discovery path. |
| copilot-console:195 | 218 * | Keep. 1,500 deferrable connector tools versus 1,500 always-loaded tools. Only the latter must fall back to a restricted launch. Both answering the question without overflow does not imply the same protection. |
| plan-kind:276 | 326 * | Keep direct transition via B2. The survivor candidate visits Scout first and primes a stash that direct Ship → Plan never initializes through Scout. |
| scout-after-work-default:102 | plan-kind:326 * | Keep direct transition via B4. The longer case inserts Plan between Scout and Ship and misses immediate restoration. |
| file-find-in-document:694 | 660 * | Keep. An impostor iframe sends the message, the bar must remain closed, then a real sender succeeds. The positive keyboard bridge alone cannot prove rejection. |
| foreman-note-retires-on-your-answer:276 | 204 | Pending draft versus escalated note. Both submit the canonical form but suppress different old controls and prose. |
| trust-add-refresh:88 | 55 | Regaining window focus versus becoming visible. Hidden-tab behavior cannot witness a focus event. |
| voice-focus-command:302 | 225 | “focus Steven” with Steve and Stevie versus “swap to Steven” after Mango and Luna activity. Same two choices and no-message outcome, different verb and roster. |
| review-answers-in-conversation:206 | 236, 276 | Free text versus diff or plan verdict. Dismissal enters different forms. |
| review-answers-in-conversation:276 | 236 | Plan verdict versus diff verdict. Keep both payloads and cancellation contracts. |
| foreman-invite:270 | 151 | External DELETE then POST with an open drawer versus direct withdrawal and invitation. The first detects a stale open flag. |
| clone-from-repo-field:387 | 341, 440, 199 | Completion while closed versus reopening during progress, network Retry, or configured-agent notice. Same path and enabled dispatch do not prove closed-form recovery. |
| orca-overlays:907 | settings-skins:82, orca-authoring-pages:360, orca-settings-companions:150, orca-fleet-chrome:309 and 71 | Generic viewport and navigation hits. None substitutes for the seeded paused missions, digest and Roundup overlay-specific checks in both skins. |
| residents-crash-recovery:347 | 307, 326 | Upgrade of a stranded failed session versus a fresh relaunch refusal or repeated exits. Same absence of recovery prompts has distinct causes. |
| voice-spoken-announcements:2290 | 2254 | Finished HTTP progress with separate held stop, start and next stop releases versus a delayed wait. Clock increments and resurrection opportunities differ. |
| intent-proposal-card-markdown:273 | 261 | Initial non-Latin answer must retry before English appears. A first-pass English response gives no retry proof. |
| dispatch-repo-picker-cache:72 | overlay-backdrop-dismiss:77, dispatch-environment-warning:291, chat-kind:16 and 214, settings-dispatch-home:80, clone-from-repo-field:234 | Shared close steps. The source primes a successful list, reopens with every read held, checks both seeded options and absence of indexing. |
| idle-stalled:90 | 103 | A 600,000 ms away poll isolates fallback clock crossing. A real workflow later holding a task exercises different machinery. |
| residents-session-control:142 | 151 | Restart on a new profile versus standalone launch. Different grant decisions even when both deny control. |

## Further checks on misleading overlap

| Sites | Why the smaller test remains, or what to do instead |
|---|---|
| repo-setup-nudge:150 / 131 / 108 | B1. Global strictness, named group and post-reset empty state differ. |
| ship-log:364 / line-drawers:1264 | Identical title. Full page uses a successful empty range then 500 on reload, requires no misleading “Shipped this week”. Drawer uses real empty seven days then 500 on reopen, checks “ledger unavailable” and no numeric chips. |
| request-input-refusal:52 / 61 | Same absent MCP bundle and refusal helper including no Claude process. Default SDK and explicit terminal refusal are separate launch contracts. |
| setup-panel:33 / 42 | Initial connection refusal and enabled Re-check versus a failed later read that must also clear a formerly Ready row. |
| copilot-first-run:11 / 30 | Only the first delays transcript by 1.5 s to test focus after replacement. |
| voice-answer-length:305 / 309 and voice-spoken-announcements:952 / 956 / 960, 1909 / 1913 / 1917 / 1923 | Shared helpers parameterize a dashboard ahead of playback, delayed or failed initial progress, failed wait and skewed clock snapshots. Preserve those branches. |
| voice-decision-key:544 / 578 | Delay before the Off reservation reaches the daemon versus delay after a ticket. Later Jev winning is insufficient without both orderings. |
| orca-overlays:893 / 900 | Same 98 distinct normalized matcher expressions from a shared helper, but Dark and Light have separate contrast obligations. |
| guided-dispatch:375 / 347 and 1008 / 668 | Pointer selection versus Enter, disabling Guided versus Tab. Do not erase keyboard or pointer coverage. |
| inbox-stuck-primaries-cmd-enter:100 / 117 / 133 | Continue, Push and Resubmit have different prerequisites, routes and target identity despite the same chord. |
| dispatch-repo-picker-cache:60 / 72 / 266 / 291 | Cold cached daemon answer with rescan held, warm browser with all reads held, reconnect invalidation and restored settings. Preserve each cache boundary. |
| file-comment-preview-surfaces:660 / 760 and file-line-comments:693 / 1169 | Inserted lines versus returning to the anchored block, and two drafts versus a settling failed write. Repeated rail and retry assertions are insufficient. |
| intent-contextual-help:160 / 35 and library-exit:113 / 86 | Touch versus mouse/keyboard and Escape versus explicit exit controls. |
| task-shaping:533 / 564 and storage:869 / 999 | Resolved versus failed held context text, and delayed walk-only data versus restart recovery. |
| voice-practice:690 / 720 | Explicit voice-card-fill on checks the routing record. Default off checks the bare spoken answer hint and hidden inbox after success. |
| task-source-writeback:223 / 234 / 208 / 185 | Refused move reason, wrong active site, exit-zero failure and secret suppression protect different conditions. |
| voice-dictation-retract:54–119 | Real selection, manual edits, idempotence and CodeMirror transactions. All six cost about 2.6 case-seconds together. Cheap does not mean redundant. |
| library, topbar-one-row | Keep exact segment count and measured fit separately, as highlighted by the repository's topbar regression note. One cannot observe the other. |

## How the wider estimate was built

Each case has a spec stem, declaration line and one-based generated title position. Exclude Linux skips and both sides of A–E. Take the first matching group below. These are search hints. A helper can hide server contact, and a route may be part of the behavior under test.

1. **F1** has multiple registered titles at the same declaration.
2. **F2** has `.route(` or `.unroute(` in its callback statements.
3. **F3** has `withDaemonDb(`, `.request.`, `fetch(`, or a word boundary followed by `api(` or `awaitapi(`.
4. **F4** is the remainder.

For F2 and F3 concatenate the TypeScript statement texts with spaces after compacting each by removing whitespace, changing single to double quotes and removing trailing commas before closing brackets. Sort distinct eligible `stem:line` strings in each group by ascending hexadecimal SHA-256 of their UTF-8 bytes. Take the first 24 sites in each group. Count all their actually executed rows. This spreads inspection across the tail without selecting just the easiest wins. A large generator counts once in the draw and contributes all its runnable cases to the denominator.

| Group | Sites in pool | Pool cases | Pool seconds | Sample cases | Sample seconds | Possible cuts | Seconds of those cuts |
|---|---:|---:|---:|---:|---:|---:|---:|
| F1 | 231 | 571 | 12,468.2 | 63 | 1,211.8 | 8 | 151.1 |
| F2 | 624 | 624 | 12,915.5 | 24 | 443.9 | 3 | 51.0 |
| F3 | 1,026 | 1,026 | 24,871.9 | 24 | 685.4 | 2 | 37.6 |
| F4 | 1,608 | 1,608 | 30,761.2 | 24 | 458.0 | 2 | 28.0 |
| **Total** | **3,489** | **3,829** | **81,016.8** | **135** | **2,799.1** | **15** | **267.7** |

### The 12 leads from initial screening

**Update for implementation.** This register preserves the initial sample for reproducibility. The [phase review](phase-1-browser-coverage.md) ruled out F2.21 after comparing the server's countdown state and listener responses. Keep both cases. The remaining 11 sites contain 14 potential cuts worth 253.1 gross seconds in the sample. The F2 rate used for implementation is 2/24. No other candidate gains credit for this change.

Only credit a cut after equivalent lower-level checks or an intact combined journey and its diagnostics have passed. All 15 possible cuts below are **inside** the wider estimate. No row is a third proven subset. Numbers after the dot refer to the sample order below.

| Ref | Spec and line | Potential cuts | Gross s | Proof needed and reason to keep |
| --- | --- | --- | --- | --- |
| F1.3 | voice-form-dispatch:853 | 1 | 12.0 | Move row 2, the synthetic 503 snapshot acknowledgement, to the same response handler with a failed POST. Keep the real daemon 409, applied edit, stopped status and manual completion. Require the identical editable fallback. |
| F1.5 | copilot-restart:80 | 3 | 29.7 | Only daemon fixtures. Replay shutdown, crash and prior recovery in source-daemon restart tests. Check the old idle state, cleanup, previous completion timestamp and no double completion for each. |
| F1.8 | voice-conversation-work:11 | 2 | 50.1 | Consider rows 1 and 3 in voice-conversation-work.test.ts with real work generations and listener observations. Preserve missed inactive projection, after-idle order and no duplicate outcome. Keep consecutive hooks and blocker in Chromium. |
| F1.10 | backlog-dependencies:204 | 1 | 36.4 | Move historical row 2 only with a real crash, historical binding, poller discovery, unchanged completion and release in task-dependencies.test.ts or a companion. Keep current and late-opened UI paths with unchecked override, disabled dependent and merged chip. |
| F1.18 | workflow-runs-keyboard:336 | 1 | 22.9 | Unavailable session row 3 may share the navigation predicate. Keep missing and stale cases. Require enabled non-null link, immediate unchanged URL on Escape, real live-list filtering and equivalent capture. Keep all three if those cannot be witnessed. |
| F2.18 | dispatch-trust-card:868 | 1 | 15.2 | Reproduce close before late 503 with a deterministic scheduler. Require no retry after cancellation and a real close and unmount witness. Keep if unmount owns the bug. |
| F2.19 | voice-spoken-announcements:1882 | 1 | 21.2 | Move the single-wait count after timeout with newer settings to transport tests only if Chromium still proves Wren and caption progression with held playback events and 850 ms advance. |
| F2.21 | voice-form-submit:530 | 1 | 14.6 | Consider 503 countdown acknowledgement only if the retired-form 409 at 566 gives the same fallback. Pin both causes, no dispatch POST and empty tasks independently. Preserve Stop disappearing and editable draft. |
| F3.9 | workflow-judge-passes:589 | 1 | 21.5 | Uses dashboard for HTTP. Retain restart, recovered pause, unrelated judge disable, resubmit 409 and cancellation in a workflow integration. |
| F3.14 | residents-crash-recovery:347 | 1 | 16.1 | Reproduce an older stranded resume with DB and restart integration. Require the same failed History state with absent recovery controls in 307 or 326 before removing any browser proof. |
| F4.2 | file-default-view:297 | 1 | 15.9 | Join 248 only if both focus origins survive. Check the bare editable scratchpad accepts d without scrolling at default height. Restore fresh selection and untouched file-row focus before u/d at both heights. Preserve the first-key regression. |
| F4.6 | foreman-settings-tabs:188 | 1 | 12.1 | End 32 on the original Foreman posture and viewport. Verify the read-only repositories card, no checkbox or combobox, Manage in Trust, exact hash, grants table and search box. Keep if a fresh deep link is needed. |

### Full sample

Seconds include all executed cases at that site. A zero in the last column means retained for sizing. It makes no claim of irreducibility. Repeat the draw with the next 24 sites per group and record false positives and missed outcomes before using these rates to plan staffing.

| Ref | Spec and line | Cases | Seconds | Possible cuts |
| --- | --- | --- | --- | --- |
| F1.1 | tour-picker:251 | 2 | 16.7 | 0 |
| F1.2 | storage:1771 | 2 | 91.6 | 0 |
| F1.3 | voice-form-dispatch:853 | 2 | 24.5 | 1 |
| F1.4 | voice-outcome-cards:377 | 2 | 34.6 | 0 |
| F1.5 | copilot-restart:80 | 3 | 29.7 | 3 |
| F1.6 | workflow-session-action-run:169 | 2 | 44.7 | 0 |
| F1.7 | operator-name:42 | 2 | 28.9 | 0 |
| F1.8 | voice-conversation-work:11 | 4 | 96.0 | 2 |
| F1.9 | plan-mockup-links:423 | 2 | 44.3 | 0 |
| F1.10 | backlog-dependencies:204 | 3 | 120.8 | 1 |
| F1.11 | voice-pill-route:6 | 2 | 28.0 | 0 |
| F1.12 | voice-dictation:441 | 7 | 69.4 | 0 |
| F1.13 | voice-confirmation-setting:284 | 2 | 38.1 | 0 |
| F1.14 | tour-picker:121 | 4 | 39.8 | 0 |
| F1.15 | multi-repo-dispatch:134 | 2 | 24.4 | 0 |
| F1.16 | persona-rail:220 | 2 | 28.9 | 0 |
| F1.17 | managed-episodes:73 | 3 | 77.3 | 0 |
| F1.18 | workflow-runs-keyboard:336 | 3 | 74.9 | 1 |
| F1.19 | residents-loop:597 | 4 | 101.1 | 0 |
| F1.20 | voice-decision-key:1450 | 2 | 59.1 | 0 |
| F1.21 | voice-cancelled-card-dismiss:53 | 2 | 32.6 | 0 |
| F1.22 | binary-update-download:11 | 2 | 21.6 | 0 |
| F1.23 | review-shortcut:308 | 2 | 55.4 | 0 |
| F1.24 | voice-indicators:438 | 2 | 29.4 | 0 |
| F2.1 | voice-picker:494 | 1 | 19.3 | 0 |
| F2.2 | headless-setup-menu:182 | 1 | 21.8 | 0 |
| F2.3 | file-publish-artifact:341 | 1 | 18.6 | 0 |
| F2.4 | whats-new:261 | 1 | 15.8 | 0 |
| F2.5 | task-shaping-settings:755 | 1 | 20.6 | 0 |
| F2.6 | library-commands:172 | 1 | 18.0 | 0 |
| F2.7 | action-rail:222 | 1 | 10.2 | 0 |
| F2.8 | voice-practice:943 | 1 | 18.7 | 0 |
| F2.9 | task-shaping-settings:1568 | 1 | 11.0 | 0 |
| F2.10 | task-shaping-settings:2144 | 1 | 16.3 | 0 |
| F2.11 | voice-spoken-announcements:2368 | 1 | 20.3 | 0 |
| F2.12 | pi-structured-interaction:109 | 1 | 34.7 | 0 |
| F2.13 | session-settings:418 | 1 | 16.1 | 0 |
| F2.14 | inbox-reply-cmd-enter:382 | 1 | 21.2 | 0 |
| F2.15 | voice-dictation:110 | 1 | 12.1 | 0 |
| F2.16 | voice-decision-key:1049 | 1 | 24.6 | 0 |
| F2.17 | repo-setup-nudge:181 | 1 | 16.4 | 0 |
| F2.18 | dispatch-trust-card:868 | 1 | 15.2 | 1 |
| F2.19 | voice-spoken-announcements:1882 | 1 | 21.2 | 1 |
| F2.20 | first-run-clone-card:911 | 1 | 13.6 | 0 |
| F2.21 | voice-form-submit:530 | 1 | 14.6 | 1 |
| F2.22 | task-shaping-settings:1902 | 1 | 25.5 | 0 |
| F2.23 | mission-archive-delete:331 | 1 | 16.5 | 0 |
| F2.24 | task-source-sync:673 | 1 | 21.6 | 0 |
| F3.1 | voice-form-dispatch:589 | 1 | 13.7 | 0 |
| F3.2 | voice-roster-settings:60 | 1 | 23.6 | 0 |
| F3.3 | task-source-sync:187 | 1 | 22.0 | 0 |
| F3.4 | settings-worktrees:1259 | 1 | 102.0 | 0 |
| F3.5 | voice-outcome-cards:506 | 1 | 14.8 | 0 |
| F3.6 | voice-surface-placement:353 | 1 | 24.0 | 0 |
| F3.7 | residents-gemini:172 | 1 | 16.0 | 0 |
| F3.8 | workflow-completion-pane:258 | 1 | 24.4 | 0 |
| F3.9 | workflow-judge-passes:589 | 1 | 21.5 | 1 |
| F3.10 | residents-sidekick:52 | 1 | 18.5 | 0 |
| F3.11 | notification-sound:339 | 1 | 13.0 | 0 |
| F3.12 | work-stream-automation:110 | 1 | 40.9 | 0 |
| F3.13 | voice-default-on:100 | 1 | 22.0 | 0 |
| F3.14 | residents-crash-recovery:347 | 1 | 16.1 | 1 |
| F3.15 | voice-spoken-message:15 | 1 | 43.4 | 0 |
| F3.16 | voice-spoken-receipt:20 | 1 | 44.0 | 0 |
| F3.17 | gemini-flag-and-dispatch:270 | 1 | 27.0 | 0 |
| F3.18 | session-settings:454 | 1 | 14.2 | 0 |
| F3.19 | bare-repository-discovery:10 | 1 | 14.2 | 0 |
| F3.20 | voice-outcome-cards:466 | 1 | 18.3 | 0 |
| F3.21 | gemini-sdk-session:595 | 1 | 26.1 | 0 |
| F3.22 | voice-resend-resident:205 | 1 | 72.0 | 0 |
| F3.23 | voice-resend:28 | 1 | 25.0 | 0 |
| F3.24 | diff-open-in-files:92 | 1 | 28.7 | 0 |
| F4.1 | residents-drawer:604 | 1 | 26.3 | 0 |
| F4.2 | file-default-view:297 | 1 | 15.9 | 1 |
| F4.3 | cost-chip:234 | 1 | 8.9 | 0 |
| F4.4 | terminal-session-name:199 | 1 | 24.0 | 0 |
| F4.5 | clone-from-repo-field:509 | 1 | 18.1 | 0 |
| F4.6 | foreman-settings-tabs:188 | 1 | 12.1 | 1 |
| F4.7 | inbox-title-bar:230 | 1 | 17.1 | 0 |
| F4.8 | foreman-profile:76 | 1 | 28.3 | 0 |
| F4.9 | residents-tour:304 | 1 | 17.6 | 0 |
| F4.10 | product-issue-reporting:453 | 1 | 15.8 | 0 |
| F4.11 | voice-form-navigation:265 | 1 | 13.5 | 0 |
| F4.12 | inbox-submit-moves-on:87 | 1 | 19.8 | 0 |
| F4.13 | native-worktree-dispatch:99 | 1 | 31.8 | 0 |
| F4.14 | agent-sdk-capacity-retry:35 | 1 | 31.2 | 0 |
| F4.15 | workflow-evidence-readiness:726 | 1 | 13.9 | 0 |
| F4.16 | guided-dispatch:717 | 1 | 13.9 | 0 |
| F4.17 | dispatch-trust-card:998 | 1 | 13.6 | 0 |
| F4.18 | voice-form-inbox:312 | 1 | 25.9 | 0 |
| F4.19 | scout-archive:337 | 1 | 13.8 | 0 |
| F4.20 | workflow-round-limit-grant:706 | 1 | 23.0 | 0 |
| F4.21 | spoken-replies-sections:61 | 1 | 15.4 | 0 |
| F4.22 | board-card-jump-shortcut:571 | 1 | 19.8 | 0 |
| F4.23 | headless-pane-surfaces:392 | 1 | 11.1 | 0 |
| F4.24 | library-tour:783 | 1 | 27.2 | 0 |
