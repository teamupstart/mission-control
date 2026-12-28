# A smaller Playwright suite

**4,146 cases today · 2 proven subsets · 75 proposed cuts including those two · 3,726 cases if the remaining leads hold at the revised sample rate.**

Start with the two removals below. Then move repeated input combinations and server decisions out of the browser while preserving the UI consequences. The two duplicates account for only **31.1 seconds** of roughly **23.4 hours of summed first attempts**. Most of the opportunity lies in how many times a feature starts from a fresh installation to prove a variation.

[Comparison register and sampling record](audit.md) · [All 737 files and CI results](inventory.md) · [Implementation sequence](phased-plan.md) · [Phase 1 guide](phase-1-browser-coverage.md)

## 1. Which behaviors are already covered

**Two pairs, no confirmed larger group.** These are the only cases I would remove without moving a behavioral assertion. With `MC_E2E_EVIDENCE` enabled, each shorter case also produces a screenshot. Neither longer case currently makes that capture. Move each capture to its matching checkpoint before retiring the case. No tests have changed. The [comparison register](audit.md) details the search across all 3,670 declaration sites. Dynamic helpers and generated branches can hide other matches, so two is a verified minimum. All locations below are in `e2e/specs/<stem>.spec.ts` at [ec551ed535](https://github.com/teamupstart/mission-control/tree/ec551ed535cd46b46e5b849f96462afff690c33f/e2e/specs).

The two cases within each pair use the same `test` import in their respective files with `{ dashboard, daemon }`, no intervening hook, skip, flag or viewport override. Each side starts independently. In `e2e/fixtures/test.ts:100-165,206-268`, the test-scoped daemon gets isolated storage, the default fixture flag seed including legacy inbox, startup picker suppressed, Setup acknowledged and the disk warning floor off. The dashboard clears local storage, pins Console, Chat, expanded visible Line, fleet residents and unguided Dispatch, then loads Fleet. Both sides require a successful preference write, visible Dispatch and zero buttons matching `^Inbox, ` before the test body. Both use Desktop Chrome with the same 20 s expectation timeout and teardown. Neither pair changes harness runtime preferences. These conditions describe the test fixture.

### A1 · Harness defaults

**Retire** `harness-defaults-propagate:29` “a new installation defaults Claude and Codex dispatches to the Agent SDK”. **Keep** [the runtime selector names the Agent SDK as the recommended choice](https://github.com/teamupstart/mission-control/blob/ec551ed535cd46b46e5b849f96462afff690c33f/e2e/specs/harness-defaults-propagate.spec.ts#L57) at 57.

| Obligation in the shorter case | Witness in the survivor |
|---|---|
| Fresh dashboard goes to `/#/settings`, clicks the Harnesses tab, makes no selection | Same route and tab before the loop, same daemon defaults. No writes between reads. |
| Claude Code runtime combobox has value `sdk` | First loop iteration resolves the identical accessible name “Session runtime for dispatched Claude Code sessions” and checks `toHaveValue("sdk")`. |
| Codex runtime combobox has value `sdk` | Second iteration resolves “Session runtime for dispatched Codex sessions” and checks the same value. Intervening option reads do not change selection. |
| Optional `new-install-sdk-defaults` capture | Keep after the loop. The helper moves the pointer and blurs focus only in evidence mode, after the checks. |

The survivor additionally requires the SDK option to read “Agent SDK (recommended)” and the alternative to read “Terminal pane” on **both** selectors. Neither case launches an agent. The same wrong selected value fails either case even if the recommendation text remains correct. The extra label checks could fail first and mask a later diagnostic. Keep per-harness step names. **2 → 1**, 12.0 s removed on the pinned run, 10.2 s median across ten runs.

### A2 · HTML preview fragments

**Retire** `preview-sibling-links:203` “a same-document fragment link scrolls to and keeps rendering its target”. **Keep** [an empty fragment link scrolls the preview back to the top](https://github.com/teamupstart/mission-control/blob/ec551ed535cd46b46e5b849f96462afff690c33f/e2e/specs/preview-sibling-links.spec.ts#L216) at 216.

| Obligation in the shorter case | Witness in the survivor |
|---|---|
| `openAlphaPreview` dispatches the same task to the fixture repo with no workflow, waits for a session cwd, writes the same two HTML files under docs | Identical helper call at 207 and 220. Same visible then closed Dispatch dialog, non-null cwd poll, Console PUT with returned layout equal to `console`, reload, visible Sessions navigation, Files tab, docs/a.html selection and visible “Mock page alpha” in the frame. |
| Link `#100%` leads to the matching id below a 2,000 px spacer | Same sandbox frame titled “Preview of docs/a.html”, same “Jump to target” link click at 210 and 223. |
| “Fragment target” heading is in the viewport | Same frame, role, name and `toBeInViewport()` at 212 and 224, before any return click. A missing target, lost document or failed scroll breaks both. |
| Optional `preview-fragment-target` capture | Transfer to immediately after 224, while the frame is still scrolled down. |

The survivor also clicks “Back to top” and checks that the original heading returns to the viewport. Keep the sibling-file and external-link cases. **2 → 1**, 19.1 s removed, 20.15 s ten-run median.

**Runtime check.** After a successful build, a focused two-worker run of these four cases plus B1 passed 6/6 in 13.7 s locally. Chromium traces confirmed both resolved SDK selectors and values, the identical frame and target check, and B1's different locator scopes. Local elapsed time is excluded from the CI model. These are comparisons against today's suite, without deleting tests or injecting faults.

**Almost a third.** In `repo-setup-nudge:150 → 131` both start empty, turn on `repo-setup` and navigate directly to Dispatch settings. The long case shows “No repository is marked Never.” before posting Never, then checks the new row, enabled Ask again, disappearance and reset. The short case's page-wide locator would also fail on a duplicate elsewhere. The long case scopes to “Repositories that never show the agent setup note”. The message appears in one current source at `src/web/components/DispatchSettingsPanel.tsx:144`, but that does not guarantee future uniqueness. Carry over the exact page assertion at the initial empty checkpoint. Line 108 starts its empty check **after** a reset, so it is not a substitute.

## 2. What the suite costs

The baseline is the [main CI run on the audited commit](https://github.com/teamupstart/mission-control/actions/runs/52378838725) on 28 Dec 2026. Discovery used Playwright 1.62.1 with `--list --reporter=json` on Node 26.7.0. I matched every listed case to a first result or skip in the Linux Node 24 logs. Scope is the Chromium project under `e2e/playwright.config.ts`, including its conditional desktop cases. The root config re-exports it. The project allows one retry on CI and none locally, retains failed traces and takes failure screenshots. Video is off. Separate Node and Electron runners are outside these totals.

| Measure | Observation | Implication |
|---|---|---|
| Footprint | 737 specs, 254,160 source lines including comments and helpers, 180 single-case files | [13e7aebd6](https://github.com/teamupstart/mission-control/tree/13e7aebd6/e2e/specs) had 497 specs on Nov 27. File count grew 48.3% in about a month. |
| Collected | 3,670 declaration sites, 4,146 distinct cases | 256 multi-case sites generate 732 cases. Converting more tests to loops alone saves zero runs. |
| Linux | 3,974 passed first try, 2 recovered, 170 skipped, 0 terminal failures | 3,976 executed across 707 files. Skips include macOS, native model, integration and evidence gates. Preserve those lanes. |
| First attempts | Median 18.0 s, p90 32.9 s, p95 42.5 s, maximum about 150 s | 544 attempts at least 30 s consume 403 minutes. Many short cases together cost more. |
| Work | 84,305.5 case-seconds plus 54.3 retry seconds | Including retries, parallel tests sum to 1,406.0 minutes. Use this to compare work across cases. |
| Test commands | 90 shards × up to 4 workers, summed 416.5 runner-minutes | Start of E2E command through pass summary. Median shard 264 s, slowest 522 s. Median time to the Running banner 29 s, 43.6 aggregate minutes already included. |
| Observed elapsed | 17m 44s from first test command to final summary, starts spread over 12m 45s | The slowest command took 8m 42s. Staggered starts matter. This interval excludes preceding job setup and subsequent teardown outside it. |

### Where time goes

| First attempt | Executions | Case-minutes | Share of work |
|---|---:|---:|---:|
| Under 10 s | 151 | 21.2 | 1.5% |
| 10 to under 20 s | 2,236 | 562.4 | 40.0% |
| 20 to under 30 s | 1,045 | 418.6 | 29.8% |
| 30 to under 60 s | 469 | 300.6 | 21.4% |
| At least 60 s | 75 | 102.3 | 7.3% |

The two longest first attempts were `workflow-unstarted-inbox:462` and `coderabbit-workflows:465` at about 150 seconds each. Both exercise timing or retry limits. Preserve the end-to-end result and investigate shortening time spent waiting separately. Even eliminating all first attempts of a minute or more would touch only 1.9% of executions. The largest opportunity by count is in the 10–20 second band.

### Reliability and concentration

The ten consecutive main push runs ending at that commit cover **900 shard logs**, all attempt one on Dec 28, 15:50–20:26 UTC by run creation time. Of 41,397 registrations, 1,700 skipped. **27 of 39,697 executed cases recovered on retry (0.068%)**, 28 failed initially (0.071%) and one still failed after retry. Nine runs had a recovery. Retries themselves consumed 675.3 case-seconds. Median observed E2E span was about 9m 39s, range 8m 12s to 20m 08s. This short rolling sample spans changing commits. It cannot establish long-term failure probability on one revision. No assertion is low value because it flakes.

- **Investigate separately.** `inbox-workflow-runs:428` (424 earlier), mixed-case PR Inspector recovery, failed first attempt in four runs, recovered three times and [failed twice in one run](https://github.com/teamupstart/mission-control/actions/runs/52367911869). Keep the actual stalled card, adoption and disappearance. Inspect poll ordering around the hold, publish and release. `copilot-acting:191` recurring mission creation, editing and cancellation recovered twice. No root cause inferred from a retry.
- **By file prefix**, `voice-` contributes 757 registered, 728 executed and 234.4 first-attempt minutes. `workflow-` contributes 257 / 254 / 121.8, `inbox-` 152 / 152 / 72.0, `residents-` 222 / 217 / 67.1, `task-` 170 / 170 / 57.4. A prefix can span multiple product areas.
- **By file**, Storage leads at 56 executed and 28.4 minutes, then voice spoken announcements 49 / 21.9, Gemini SDK session 38 / 20.2 and voice decision key 60 / 19.9. The 20 costliest files account for only 21.2% of first-attempt time. The heaviest shards were 32 (local review, 522 s), 27 (Inbox, 500 s), 24 (mixed including idle stalls, 450 s), 59 (Storage, 436 s) and 88 (workflow publication and review, 421 s). A1 and A2 ran on 23 and 39.


## 3. The first 75 cases

These are work packages for a future refactor. Each is independently reversible. Risk grows down the table. Counts refer to collected cases, including all unchanged skips. Within each package the seconds are the **measured first attempts proposed for removal** at the baseline commit. They are the gross ceiling before extra steps or replacement tests. No row counts the same case twice.

| Order | Cases touched → kept | Net cut | Total left | Gross seconds | Planning estimate for net work saved |
|---|---:|---:|---:|---:|---:|
| A · Two behavioral subsets | 4 → 2 | 2 | 4,144 | 31.1 | About 31 s with evidence off |
| B · Single journeys | 17 → 8 | 9 | 4,135 | 105.1 | 53–84 s |
| C · Server-only checks | 11 → 0 | 11 | 4,124 | 131.7 | 33–99 s |
| D · Repeated input values | 61 → 28 | 33 | 4,091 | 479.6 | 240–432 s |
| E · Integration variants | 54 → 34 | 20 | 4,071 | 654.6 | 0–327 s |
| **Named work** | **147 → 72** | **75** | **4,071** | **1,402.1** | **About 6–16 min** |

Net ranges model the cost of the extra work. B spends 20–50% of displaced time on extra checkpoints. C spends 25–75% on HTTP or engine tests, D 10–50% on data tables and render checks, E 50–100% on process or persistence integration. Subtract actual replacement runtime and added survivor duration before crediting savings. If a move is slower or loses an obligation, retain the case. Even full success here cuts only 1.8% of cases and roughly 0.4–1.2% of summed work. No proportional wall-time claim.

### B · Join checkpoints in one journey

For each row keep the destination's starting state. Preserve negatives, persistence checks and evidence hooks. Use named steps for diagnosis. The important risk in these small merges is an earlier failure preventing a later check.

| ID | Source lines → host | Seconds | Required union and risk |
|---|---|---:|---|
| B1 | `repo-setup-nudge:150 → 131` | 8.3 | Add page-wide visibility before the first POST alongside the group check. Otherwise an unrelated duplicate becomes invisible to the test. |
| B2 | `plan-kind:202,276 → 254` | 26.7 | Before touching Kind, assert exact six value/text pairs in order and Ship selected. Keep initial default, Plan Validation label, rail and screenshot. Return directly to Ship, reassert default and Foreman complete. Keep the separate via-Scout path at 326. |
| B3 | `plan-kind:309 → 292` | 12.1 | Resolve No-Mistakes Review before switching as in 309, confirm the same id after, preserve manual choice, Plan and rail checks, then switch to Ship and require that exact id. A reset to the default would otherwise pass. |
| B4 | `scout-after-work-default:102 → 82` | 13.8 | Check original default, Scout None value and text, No handoff and absence of Foreman complete, then restore Ship directly and verify both value and rail. |
| B5 | `scout-after-work-default:133 → 117` | 11.5 | Carry the original workflow id through a manual override and Ship return as in B3. Do not combine manual and automatic restoration. |
| B6 | `trust-workflows-grant:181 → 147` | 13.9 | Read liveEnabled and checksEnabled before staging, retain empty allowlist before grant, pressed states and exact allowlist poll. Compare both untouched fields afterward to detect a destructive PATCH. |
| B7 | `line-strip:170 → 83` | 7.8 | At first stable Fleet render require one .line and zero inside header.topbar, before seeding or navigating. Keep the stage order and live counts. Geometry remains separate. |
| B8 | `settings-dispatch-home:208 → 80` | 11.0 | Keep the immediate no-reload round trip intact. After closing the final plain dialog, return to the off panel, check it on, poll GET /api/ui/config for true, reload and verify still checked. If the second toggle could mask a first-write failure, retain 208. |

### C · Route and engine coverage without a browser

Use `node:test` and `node:assert/strict` with private state. The named files under `test/` are starting points. Audit the missing assertions at each destination. Keep the built boundary when it is the subject. Do not introduce a dist dependency into the fresh-checkout Node suite.

| ID | Line(s) and cut | Seconds | Destination, proof and risk |
|---|---|---:|---|
| C1 | `agent-environment:311` · 1 | 8.1 | Extend agent-environment.test.ts or a companion buildApp route test. Seed the saved login-shell row, assert unknown value 400 without echo, unchanged GET including revision/source, valid PUT then all three reserved-name refusals. Preserve redaction and middleware. |
| C2 | `telemetry-settings:618` · 1 | 13.1 | Extend telemetry-ingress.test.ts with real HTTP parsing, collection on, forged daemon event rejected inside HTTP 200 and oversized input 413. A schema-only test misses body limits. |
| C3 | `plan-kind:431` · 1 | 9.0 | Use task-kind-defaults-creators.test.ts plus POST /api/tasks on omitted workflow. Check the built-in plan-validation id, keep explicit-null UI at 411. Omission and None can diverge. |
| C4 | `product-issue-reporting:933` · 1 | 11.2 | Extend product-issues-http.test.ts and product-issues-mcp.test.ts. Preserve missing-token 401, unattributed 404, browser lacking confirmation 400, zero fake gh creates and fixture destination. Keep real route guards. |
| C5 | `voice-call-auto-mute:134,157,179` · 3 | 19.3 | Extend voice-call-hold-http.test.ts with fixture hello, exact log counts and fields for duplicate detection, clearing, failure, holder changes in both orders and hold-off. If in-process logging differs, use a source-daemon integration or keep. |
| C6 | `workflow-judge-passes:374,398,499,532` · 4 | 71.0 | Use workflow-repair-cycle.test.ts patterns with fake judges, real persistence and resubmit route. Pin default fifth skip, repeated attempts and recovered segments counting once, last-round earned pass, downstream attempt count, workflow cap 409 and blocked state. Keep restart and visible operator paths separate. |

Only 25 executed cases lack an obvious page, dashboard, context or browser fixture name. They include real tmux and restart work. Conversely C2 and the last case of C6 request dashboard just to use its request client. Never delete based on fixture text alone.

### D · Make the lower layer own the input matrix

Row numbers are **one-based source order** in the named generator. Run the full original data table at the new layer before trimming any browser rows. Preserve distinct rendered states and the full interaction in each retained representative. Loss of browser combinations is a real risk even when the data is still tested.

| ID | Site and size | Seconds | Representatives and replacement |
|---|---|---:|---|
| D1 | `pull-request-writing-editor:284` 25 → 5 | 297.4 | Keep 1, 9, 16, 23, 24 covering sections, formatted Setext, list/quote/fence, bold followed by a rule, indentation. Test all 25 through parsePullRequestWriting, markdown-render.test.ts and settings round trips. Assert byte identity, element counts and text, unchanged shipped source until Save, personal revision afterward. Keep file-input, dirty state and visible preview in Chromium. Watch frontmatter ambiguity and render differences. |
| D2 | `residents-spend:16` 11 → 6 | 65.0 | Keep all five launch branches (1,3,4,9,10) and unknown model 11 with both recovery options. Extend residents-spend.test.ts with all model ids, stored $20 cap, revision and enabled launch eligibility. Check rendered selected option for each priced non-launch row. Risk is a catalog-specific label or price mismatch. |
| D3 | `agent-environment:202` 5 → 3 | 26.8 | Keep rows 1, 4 and 5 for invalid assignment, duplicate and failed save. Exercise reserved home and two names on a line through the same draft validator and write decision. Require identical message, no PUT, retained draft and prior row. Keep reload and write-spy checks for each UI outcome. |
| D4 | `voice-conversation:84` 9 → 6 | 47.8 | Keep 1,4,5,6,7,8 for multi-filler, competing name, custom word, multiword name, command-like name and colon. Move only filler variants 2,3 and semicolon 9 after voice-conversation-routing.test.ts covers each partial, no dictation header or early start, final target and no extra turn. Preserve hold/release, greeting and draft checks in the browser. |
| D5 | `plan-mockup-links:347` 5 → 4 only if proven | 20.8 | Keep rows 1–4. Keep row 5 unless the surviving browser coverage drives both a null document (row 3) and a document with no text or image (row 5) through the same React effect in `CheckoutDocument.tsx` and verifies the visible “This file cannot be previewed here.” alert for each. A decoder test or static render alone is insufficient. Preserve the modal inset, Back dismissal, original draft and existing focus checks. |
| D6 | `mission-after-work-workflow:261` 6 → 4 | 21.8 | Keep every default and bugfix opt-out (1,2,3,5). Prove plan and document explicit None round-trip by template creation and schedule readback, including UI-to-payload conversion. Keep separate browser cases if either kind has its own opt-out behavior. |

### E · Move expensive variants only after integration parity

| ID | Site and size | Seconds | What stays and what has to pass first |
|---|---|---:|---|
| E1 | `storage:1047` 5 → 2 | 102.9 | Keep root growth and shrink amid DB writes (1,4). Run later growth, simple shrink and file replacement against a real filesystem and ledger, preserving walk count, adopted false, bytes, timestamps and restart. Keep both first and refreshed UI ages. |
| E2 | `storage:1107` 5 → 2 | 97.9 | Keep file and directory during activation (1,4). In storage-ledger.test.ts or a source-daemon fixture reproduce each temporary swap at its exact point. Verify unverified history survives without restoring the total. Never simplify into a mocked size return. |
| E3 | `workflow-persona-repository-access:159` 15 → 11 | 103.8 | Extract 11–14, both provider login failures, exhausted quota and provider fallback. Reproduce dirty Git state and enabled grant with fake providers in a workflow integration. Pin call order, errors, no verdict where refused, fallback and snapshot cleanup. Keep query history, citations, both successful providers, restart and all distinct Runs UI. |
| E4 | `workflow-pull-request-mismatch:194` 17 → 12 | 220.3 | Test 9,10,11,12,15 in session-action-runtime-publication.test.ts or a sibling with real Git and fake gh. Preserve missing-tree retry, return to base, changed work missing proof, unchanged Inspector and external checkout transitions. Require exact waits, sibling delivery, accepted-tree and warning outcomes. Keep base retry, detached ahead, unchanged, ordinary external and manual/follow-up paths in Chromium. If any copy, control or transition lacks a browser witness, leave that row. |
| E5 | `voice-answer-length:325` 10 → 6 | 118.7 | Keep 1,4,5,6,9,10. Exercise remaining partial, missing-stop, fallback-stop and late-partial sequences in voice-speech-caption-timing.test.ts plus speech-parts integration. Pin PCM starts, spoken vs matched counts, no duplicate audio, frozen stop time/revision and fade. Retain distinct clock, opt-in, interruption and rendered pacing paths. |
| E6 | `voice-form-submit:230` 2 → 1 | 11.0 | Retain actor refusal. In voice-form-http.test.ts or the task-route fixture replay a valid claim under text/plain and require 403, confirmed refusal and no task. Assert the shared response leaves the original draft editable in Chromium. Keep both if the responses diverge. |

Preserve requested evidence modes. If a retired variant owns a unique diagnostic screenshot, supply the same capture at a matching witness or leave that variant until its evidence obligation is resolved. Do not remove required checks to hit a number.


## 4. How to reach a materially smaller suite

**Treat 3,700 as the initial sizing scenario. Verify coverage after each batch.** The named work leaves 4,071. For another 371 cases, use the [file inventory](inventory.md) to find the largest remaining case counts in each group, using cost to break ties. It partitions the 3,829 remaining executed cases, excluding all 147 named hosts and candidates. The 170 Linux skips stay outside the savings model. Start each group with the [sampled candidates](audit.md) before applying its rate elsewhere.

| Pass and priority | Eligible for review | Sampled leads / sampled cases | Modeled cut | Gross case-minutes | Main failure to guard |
|---|---:|---:|---:|---:|---|
| F1 · Remaining generated variants | 571 | 8 / 63 | 73 | 26 | Losing a provider, platform, lifecycle or real input method by treating rows as data only |
| F2 · Single cases with direct route interception | 624 | 3 / 24 | 78 | 25 | Faking away a real stale response, unmount or user recovery |
| F3 · Other singles with explicit data or server setup | 1,026 | 2 / 24 | 86 | 23 | Losing restart persistence, actual middleware or a UI change triggered by an event |
| F4 · Other single cases | 1,608 | 2 / 24 | 134 | 31 | Merging independent failures or changing focus, geometry or starting state |

These are **review leads**. Keep each case until its replacement is proven. The sample includes 96 declaration sites and 135 executed cases outside A–E. For each group multiply the population by the sample's possible cuts per case and round to nearest whole with halves up. For time, use the share of actual sample seconds occupied by the leads in that group. For example, F3 projects 1,026 × 2/24 = 85.5 cases and 24,871.9 × 37.6/685.4 = 1,364 seconds. The small samples and correlated variants make this a sizing exercise. Some candidates need new integration fixtures, which could eliminate the benefit. No savings from the sample are added a second time.

- If none of the leads survives, stop at the proven work. If half of the modeled additional cuts hold after A–E, expect about **3,885 cases**. At the observed lead rate the projection is **3,700** (446 fewer, 10.8%) and roughly **128 gross case-minutes** including A–E. If replacement tests and longer survivors consume 25–75% of the F savings, the combined net estimate is about **32–95 case-minutes** per suite. Assuming leads cost as much as the average case in their group would raise the gross estimate to 154 minutes. Use measured costs before each expansion. A1 and A2 ran outside the five longest shards, and fixed setup still runs. Check the elapsed interval independently before claiming a faster CI run.
- **Phase review update.** Keep both countdown cases in `voice-form-submit:530,566`. One loses the acknowledgement after the server starts the countdown. The other retires the form before the server accepts it. [The phase guide](phase-1-browser-coverage.md) explains why the similar recovery screens cannot replace one another. Removing F2.21 from the lead count changes F2 from 3/24 to 2/24 and 51.0 to 36.4 sample seconds. That models 52 cuts and 17.7 gross minutes in F2. Holding the other assumptions fixed gives **3,726 cases** (420 fewer, 10.1%) and **121 gross case-minutes** including A–E. Use this more conservative scenario for implementation. The original draw above remains the comparison point. At the same replacement costs, the revised range is about 30–89 net case-minutes.
- A **20% reduction** would mean at most 3,316 collected cases, a further 410 beyond the revised scenario. Current evidence does not justify promising that. To test that ambition, re-audit the remaining cases by shared user outcome across files after F, including helpers hidden from static scans. Require named witnesses for every additional cut. If that inventory falls short, stop and publish the shortfall. Do not convert the gap into a quota.
- **Start F1** with voice decision key, voice announcements and tour picker. Split data variations from distinct event ordering. **F2** starts with Task shaping Settings and Voice decision key. Move ordering permutations into deterministic state tests while keeping representative two-window, reload, timeout and refusal behavior. **F3** starts with Storage and Inbox workflow runs. Replace UI-as-setup only after matching server seeds and event effects. **F4** starts with Guided Dispatch, Trust folders and Residents drawer. Merge only contiguous checks on the same screen with compatible initial state.
- Do not count moving suites to nightly, hiding cases with skips, file consolidation, sharing daemons, collapsing rows into a loop, reducing retries, dropping traces or adding shards as pruning. The goal is fewer independent browser executions for the same behaviors. Keep the browser regression rule in AGENTS.md.

## 5. Execution and stop conditions

1. **Rebaseline on the implementing branch.** Resolve titles and source spans again. Record the original case id, fixture and hook chain, flags, inputs, order, observable UI and server outcomes, negative and timing checks, diagnostic captures, replacement test and reviewer disposition. Track every emitted row of a generator. Keep unclear rows. Refresh the count after each batch so a renamed or already removed test is never credited twice.
2. **Prove before removing.** For A, compare each trace against the exact witness and preserve captures. For B, first add the missing checks at the specified state and verify the union. For C–E, add failing lower-layer controls for the same fault, then pass those controls and retained browser witnesses together. Examples include a wrong SDK value with correct label, a missing fragment scroll, a duplicate empty message, an extra PUT on invalid input and accepting a changed publication tree. Use isolated temporary fault injection, never ship a mutation. Check that the intended surviving test detects each fault.
3. **Keep the coverage boundary.** Under AGENTS.md and e2e/README.md, every visible change still needs Playwright. Preserve distinct pointer versus keyboard paths, focus, accessibility names, live SSE, cross-window races, first paint, geometry, built asset loading and restarts where those are the regression. Node tests own pure rules, exact markup and route-only permutations. Preserve the existing fake agents and SDKs, modal insets, role-based locators, test-scoped daemons and private state. Preserve real Git, tmux and process boundaries when required. Avoid new production seams solely to change the count.
4. **Verify each batch.** Run `node --test --import ./test/setup-state.mjs --import tsx test/markdown-render.test.ts` with the actual affected files substituted. Build with `npm run build` before focused browser runs. For example, `npm run test:e2e -- harness-defaults-propagate.spec.ts preview-sibling-links.spec.ts repo-setup-nudge.spec.ts`. Exercise changed survivors independently, then together, and repeat risky paths with `--repeat-each=3 --retries=0`. Compare list manifests, including conditional platforms. Update e2e/README.md and any focused selectors or screenshot references. Run the repository's type, lint and consistency gates and relevant smoke checks. Leave full suites to CI.
5. **Expand on evidence.** Use small single-feature changes. Review the first 24 sites per F group, then another independent sample before extrapolating. Re-rank by verified net case savings. After each batch compare equivalent CI runs with the same worker, shard, retry and trace settings. Record displaced time minus replacement cost, longest shard, p95, failed-first executions and skip reasons. Use at least ten comparable runs for a direction check. A new retry cluster, an unaccounted skip, a missed fault, a replacement slower than its source or an obscured independent failure pauses that group. Restore the original case until the gap is understood. Recheck native-only outcomes in the lane that can execute them.
6. **Keep it smaller.** At UI review, identify the owning journey first. If existing setup reaches the change, extend its assertions. For every new matrix, show what user-observable distinction requires each additional fresh browser. Track net registered cases and covered outcomes together. This is a review habit, with no proposed change to CI configuration.

## Decisions and scope

The operator chose **fewer independent Playwright cases**, **preserve distinct behaviors across test layers**, and **merge only within one coherent journey**. The figures above are estimates under those decisions. No numerical cut was imposed. This is a new planning-only audit. It supersedes no feature plan or test contract and changes no tests, production code or workflows.

The [audit register](audit.md) explains the screening limits and close calls. The [inventory](inventory.md) contains the run links, every retry-affected title, and an alphabetical per-file accounting.

**Review decision.** The operator approved revision 1 and selected **Create phased implementation plan**, with the scheduling note “The schedule as sol 6.2 high effort”. Use Codex with GPT-6.2 Sol (`gpt-6.2-sol`) and high effort for the test refactoring. Schedule the work in the backlog with the planning session as a merge prerequisite. Implementation starts separately after publication.
