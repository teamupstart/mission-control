# Phase 1 · Preserve coverage with fewer browser cases

[Source plan](plan.md) · [Implementation sequence](phased-plan.md) · [Comparison register](audit.md) · [Inventory and CI results](inventory.md)

**Outcome.** Run fewer independent Playwright cases while preserving every distinct feature, regression and failure condition across the appropriate test layers. Start with the two proven behavioral subsets. Evaluate the remaining opportunities against the real code. Prefer a smaller verified reduction to a larger one with an uncovered behavior.

## Entry, scope and constraints

- Work only in **mission-control** after the planning pull request merges. There are no implementation prerequisites or sibling repositories. This is the sole implementation task, scheduled on Codex with GPT-6.2 Sol at high effort.
- Read the linked documents first. The source plan gives the exact candidate lines, generated row numbers, initial conditions and assertion unions. This guide gives the order, coverage requirements and stop conditions. Locations such as `plan-kind:254` mean `e2e/specs/plan-kind.spec.ts` at the audited commit. Resolve current lines by title and semantics before acting.
- Limit changes to `e2e/specs/`, relevant test fixtures, `test/` and affected test guidance or selectors. Preserve the built dashboard and daemon, native-only and evidence-only runs, all existing feature gates, test-scoped state and fake agent binaries and SDKs. Keep distinct keyboard, pointer, focus, first paint, inset, layout, live event, cross-window and restart proofs in the owning UI environment.
- Leave application code, feature defaults, wire formats, schema, migrations, package scripts, shard settings, retries, timeouts, tracing and deployment unchanged. No new UI component or user-facing feature is planned. A test that needs a new production interface for the move stays in place. Do not claim savings from skips, renames, moving to a different schedule or running the same journeys in an inner loop.

## 1. Reconcile the starting population

Record the starting SHA, Playwright version and list output. Use a private ignored evidence directory. Build before running browser cases. Discovery alone runs no test bodies.

```sh
mkdir -p .evidence/playwright-reduction
git rev-parse HEAD
node_modules/.bin/playwright --version
node_modules/.bin/playwright test --config e2e/playwright.config.ts --list --reporter=json > .evidence/playwright-reduction/before.json
npm run build
```

The reference population is 4,146 registrations in 737 spec files. The Linux baseline splits into 170 skips, 147 named cases in A–E and 3,829 other executions. Record drift. A case gone before this branch earns no credit. Identify each generated input by its expanded title and value as well as its one-based position. Resolve enclosing hooks, test.use, fixture defaults, release points, input device, browser state and platform. Look for consumers of old titles, screenshot paths and focused filters.

Keep a row per affected case in the review evidence, including source, current title, setup, steps, every positive and negative assertion, timing and persistence checks, capture, destination, before and after cost, fault used to validate the destination and disposition. Mark a case retained if any obligation lacks a witness. Pair each removal with its proof in the same reversible change. Work by feature within this one merge unit.

## 2. Retire the proven subsets first

Read `e2e/fixtures/test.ts`, `e2e/fixtures/daemon.ts` and the local capture helpers. Both sides of each pair must still use the same isolated defaults, legacy Inbox seed, acknowledged Setup, startup picker suppression, storage limits and Fleet readiness. Compare real locators and helper arguments. Preserve both optional screenshots via the existing `shoot` helpers under `MC_E2E_EVIDENCE`.

| Pair | Implementation and independent failure check |
|---|---|
| A1 · `harness-defaults-propagate:29 → 57` | Keep fresh Settings → Harnesses without selection. In the Claude Code and Codex loop retain the two `sdk` value checks and the recommended SDK and Terminal pane option text for each. Add the `new-install-sdk-defaults` capture after the loop. Verify a wrong value with correct labels fails on each harness separately. |
| A2 · `preview-sibling-links:203 → 216` | Keep the same `openAlphaPreview` dispatch with no workflow, cwd poll, two seeded files, Console readback and rendered alpha heading. Click the same fragment in the same frame. Require the target in viewport before capturing `preview-fragment-target` and clicking Back to top. Check the original heading is in view. Verify a broken fragment fails even if the top is initially visible. |

Use named steps or failure messages so the surviving tests identify the failed checkpoint. The existing sibling-file and external-navigation tests, held first read and stale-poll regressions remain independent. Refresh the relevant evidence sections of `e2e/README.md`. The preview section's focused sibling-link command does not currently select the fragment journey. Include a way to regenerate both transferred captures without changing the existing output paths.

## 3. Merge checkpoints within one journey

Apply the exact assertions in the source plan's B table. Add the missing checks while the smaller case still runs, compare results and only then remove the smaller case. Each journey must still run in isolation. If an earlier step supplies state that the original case had to discover for itself, keep both.

| Journey | What to verify before crediting a cut |
|---|---|
| B1 · `repo-setup-nudge:150 → 131` | Add the strict page-wide empty message alongside the named-group assertion before the first Never POST. Detect a duplicate elsewhere. Keep the real no-reload update and reset. |
| B2 and B3 · `plan-kind:202,276 → 254` and `309 → 292` | Check the ordered six options, selected Ship and its original default before switching. On direct return check workflow and rail. In the manual case carry the exact chosen id. Keep the separate via-Scout sequence. |
| B4 and B5 · `scout-after-work-default:102 → 82` and `133 → 117` | Preserve direct Scout and Ship restoration, text and value of None, missing Foreman completion, No handoff and rail state. Keep the manual and automatic paths independent. |
| B6 · `trust-workflows-grant:181 → 147` | Capture both enablement values before staging. Check exact empty and granted allowlists and pressed states, then detect accidental changes to either unrelated field. |
| B7 · `line-strip:170 → 83` | Before seeding, require one Line and zero inside the topbar. Preserve live counts, order, separate segment count and independent geometry tests. |
| B8 · `settings-dispatch-home:208 → 80` | Preserve the immediate bidirectional round trip. Require unambiguous persistence of the relevant write through config readback and reload. Keep 208 if toggling again masks a failed first save. |

## 4. Transfer only checks the new layer can observe

Use `node:test`, `node:assert/strict` and existing source fixtures. Use `renderToStaticMarkup` for exact static markup. Avoid new DOM test frameworks, test ids or dependencies on built files in the Node suite. Keep the preload, use `tempDir` from `test/temp-root.mjs` for fixture directories and set any fixture `MISSION_HOME` before dynamic imports that resolve it. For a source-daemon test, provision the native lock with `ensureNativeStateLockAddon` from `test/helpers/native-state-lock.ts`. Never point a fixture at operator state. Preserve teardown after errors and cancellation.

### C · Actual route and engine behavior

Use the real request handlers and parsers. A unit test of the final return value alone loses middleware, ordering and durable effects. Reuse existing coverage where the inputs and effects actually match.

| Source | Destination and evidence |
|---|---|
| C1 · agent-environment | Use `test/agent-environment.test.ts` or a route companion. Reproduce the isolated login shell and saved variable from the suite hook. Through `/api/agent-environment`, check the unknown field 400, no echoed value, unchanged names, revision and source, accepted write and three reserved-name refusals. |
| C2 · telemetry-settings | `test/telemetry-ingress.test.ts` already exercises admission. Exercise the HTTP route in `src/server/routes.ts` with collection on. Check zero admissions and exact rejection inside 200, and the streamed body limit returning 413 via `parseBoundedBody`. |
| C3 · plan-kind | Pair `test/task-kind-defaults-creators.test.ts` with a real POST to `/api/tasks` for a backlogged plan omitting workflow. Check `builtin-workflow:plan-validation`. Keep explicit None and saved null in Chromium. |
| C4 · product-issue-reporting | Compare `test/product-issues-http.test.ts` and `test/product-issues-mcp.test.ts` first. The HTTP suite already checks 401, 404 and 400. Match the empty attribution, missing confirmation, zero fake gh creates and fixture destination. Keep the built case if attribution or fake transport cannot be reproduced. |
| C5 · voice-call-auto-mute | Start with `test/voice-call-hold-http.test.ts`. Preserve shell hello and flags, duplicate and clear log counts, failure string, holder changes in both arrival orders, timestamps and hold-off fields. Use a real source process if needed to observe emitted logs. |
| C6 · workflow-judge-passes | Use `test/workflow-repair-cycle.test.ts` patterns with fake judges, real attempts, persisted evidence recovery segments and resubmit. Check distinct rounds, fifth skip, earned pass, downstream count and cap 409 with blocked state. Leave visible verdict history and restart paths covered. |

### D · Input tables

Port every original value and expected outcome before trimming rows. The keep lists below are minimum representatives in the original source order. If the source order drifted, follow the values and branches in the [source plan](plan.md). A lower-layer test must call the real implementation. Do not recreate a private decision in test code.

| Source and rows to keep | Required parity |
|---|---|
| D1 · pull-request-writing-editor · 1, 9, 16, 23, 24 | Compare all 25 file imports to the leading-rule cases in `test/pull-request-policy.test.ts`. Use `parsePullRequestWriting` in file and body modes, `test/markdown-render.test.ts` for element counts and text, and settings round trips for unchanged shipped bytes before Save and personal bytes and revision afterward. Keep file selection, dirty state and actual preview. |
| D2 · residents-spend · 1, 3, 4, 9, 10, 11 | Cover every id in `test/residents-spend.test.ts` with price availability, cap, revision, selected model and launch eligibility. Keep all real launch branches and both unknown-model recovery options. |
| D3 · agent-environment · 1, 4, 5 | The schema is shared but `AgentEnvironmentSettings.tsx` owns the decision to send a PUT. Schema tests cannot prove no write, the retained draft, prior row, error, reload and distinct images. Keep rows 2 and 3 until all these checks have witnesses. |
| D4 · voice-conversation · 1, 4, 5, 6, 7, 8 | Replay filler and punctuation variants with `test/voice-conversation-routing.test.ts`. Require each partial, no early start or dictation header, correct final target and no extra turn. Keep actual hold, release, greeting and draft. |
| D5 · plan-mockup-links · 1–4 | The missing-content fallback lives in a React effect in `CheckoutDocument.tsx`. A fetch decoder or static render alone cannot prove it. Keep row 5 unless null document and missing content exercise the same actual alert path with draft, inset and Back preserved. |
| D6 · mission-after-work-workflow · 1, 2, 3, 5 | Prove Plan and Document opt-out from selection through template creation and `/api/schedules` readback. Preserve explicit None versus omission. A creator-only default test misses the UI conversion. |

### E · Integration variants

Test the full original inputs in the destination and the surviving browser state in the same change. Preserve all unique screenshot modes. Keep any case whose defect requires the built asset, real clock or cross-process order that a replacement cannot observe.

| Source | Implementation boundary |
|---|---|
| E1 and E2 · storage:1047 and 1107 | Keep rows 1 and 4 of each generator. Augment `test/storage-ledger.test.ts` and `test/storage-usage.test.ts` or a source-process companion with actual files, aliases, precise swap points, growth, shrink and replacement. Check walk count, bytes, timestamps, non-adoption, restart and unverified history. Keep UI ages and evidence images. |
| E3 · workflow-persona-repository-access | Evaluate rows 11–14 with real dirty Git state and enabled grant. Use fake providers to check login refusals, exhaustion, fallback, exact call order, verdict absence and snapshot cleanup. Keep visible errors, provider successes, restart, query and citation proof. |
| E4 · workflow-pull-request-mismatch | Evaluate rows 9–12 and 15 with `test/session-action-runtime-publication.test.ts` and its harness. Retain real Git, fake gh, retry and return to base, accepted-tree checks, Inspector, sibling delivery, other checkout and waits. Retain any unique Runs controls, explanations or warnings in Chromium. |
| E5 · voice-answer-length | Keep 1, 4, 5, 6, 9, 10. Use `test/voice-speech-caption-timing.test.ts` with `test/voice-speech-parts-http.test.ts`. Check partial ordering, PCM starts, missing and fallback stops, late partials, matched counts, single playback and frozen timing. Keep visible fade and interruption. |
| E6 · voice-form-submit:230 | Keep the agent caller refusal. A valid claim with text/plain must reach the native task route in the integration. Extend `test/voice-form-http.test.ts` or its task-route companion for confirmed 403 and zero stored tasks. Preserve editable original input in the browser. |

## 5. Calibrate before expanding

Rebuild the disjoint F1–F4 groups using the [comparison register](audit.md) and [per-file counts](inventory.md). Exclude skips and both sides of A–E even if an attempted move was abandoned. Resolve all 96 sampled sites and log a specific reason for each accepted or retained lead. Check the next 24 distinct sites in each group's sorted draw, excluding previously reviewed sites and aliases. Compare actual cuts per executed case and their share of observed duration with the first sample. Keep a separate list of remaining sites so a row cannot be credited twice.

**Keep F2.21.** In `voice-form-submit:530`, the daemon starts the countdown, the browser loses the acknowledgement to a 503 and a real pending listener check must be rejected after close. At 566 the server binding is retired before presentation. The 409 leaves no check at all. `src/web/lib/voice-forms.ts` returns null for a non-snapshot 409 and throws for the 503. Retain both screens, negative dispatch checks and both captures. This removes one of 15 provisional leads from the sample and revises the F2 projection to 52. The original measurements are unchanged.

- **F1** checks generated inputs. Begin with the three daemon-only Copilot restart histories. Preserve shutdown, crash and prior recovery, previous completion and no second completion. In voice-form-dispatch, test the synthetic 503 snapshot acknowledgement against the same applied edit and manual recovery as the real 409, including the POST and unchanged draft. Check conversation generations, historical dependency release and Runs keyboard behavior separately. Keep different clocks, event sources and provider branches.
- **F2** inspects route interception. Check cancellation after a closed Dispatch form and the one-wait speaker timeout against real unmount and caption behavior. Do not group snapshot failures with countdown failures. Keep genuine cross-window and stale-response races.
- **F3** inspects server setup. Reproduce the recovered judge pause through restart, other-judge disable, refused resubmit and cancellation. Keep the stranded resident upgrade until equivalent History controls and migration effects are proven.
- **F4** looks for compatible adjacent UI steps. Try Files paging with the editable scratchpad only if untouched file-row focus is preserved. Try the read-only Live repositories card at the end of the Foreman tab journey only with the same initial posture and destination. Preserve all roles and absences.

Expand in descending case count within each group, breaking ties by measured work. Apply the same checks as A–E to each new candidate, including cross-file helpers. Pause each group at an unexplained skip, a missed fault, newly clustered retries, lost diagnosis or higher replacement cost. Restore that case and the preceding valid state. Revisit the remaining shared outcomes across files and document where the evidence runs out. Report the measured shortfall against the scenario. Do not treat 3,726, 3,700 or a 20% cut as a quota.

## 6. Verification for the implementing task

Use focused commands for each changed batch, substituting the actual affected files. Preserve the host lease and isolate risky cases with their exact current titles. Example checks for the first witnesses and the writing matrix follow.

```sh
npm run test:e2e -- --workers=2 --trace=on harness-defaults-propagate.spec.ts preview-sibling-links.spec.ts repo-setup-nudge.spec.ts
MC_E2E_EVIDENCE=1 npm run test:e2e -- --workers=1 harness-defaults-propagate.spec.ts preview-sibling-links.spec.ts -g 'the runtime selector names|an empty fragment link'
npm run test:e2e -- --repeat-each=3 --retries=0 repo-setup-nudge.spec.ts -g 'follows a choice made elsewhere'
node --test --import ./test/setup-state.mjs --import tsx test/pull-request-policy.test.ts test/markdown-render.test.ts
npm run test:e2e -- pull-request-writing-editor.spec.ts
node_modules/.bin/playwright test --config e2e/playwright.config.ts --list --reporter=json > .evidence/playwright-reduction/after.json
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
git diff --check
```

Keep the selected survivor titles or update the filters. Confirm the two transferred PNGs are newly generated in the expected `e2e/.artifacts/` directories and depict the intended states. Run the relevant browser checks individually and together. Repeat timing-sensitive ones three times without retry. Demonstrate detection using isolated negative controls before and after each move. Examples include an extra empty message, an invalid write reaching HTTP, a second completion after restart and a changed tree being accepted. Remove temporary faults and confirm clean results. Run smoke after building if a bundle or runtime boundary is involved. Rely on CI for full suites and verify gated scenarios in their own environments.

Compare list manifests by project, source and full title including expansions. Explain all additions, removals, renames and platform skips. Preserve the existing seeded state, live event and modal-inset guarantees. Recheck the recurring Inbox Inspector and Copilot flakes separately from pruning. Track initial failures, recoveries and final failures with denominators.

For each batch compare like-for-like timings, subtracting added survivor time and all replacement work from displaced first attempts. Include the comparison units, shard and worker counts, retry and trace settings, p95, slowest shard and elapsed span. Use existing CI history and subsequent comparable runs for the ten-run direction check. If samples are insufficient, show the counts and mark the trend unknown. Keep estimates separate from measured savings.

## Merge, rollback and handoff

Merge only when the surviving witnesses and replacements pass, every removed case has a documented mapping, evidence remains reproducible and the list shows a reduction with no unexplained disappearance. Include the per-feature decisions, new test names, actual net case and time figures, retained exceptions and verification results in the implementation review. Keep proof artifacts ignored. Reverse a failed move as a unit, restoring its original test before removing any substitute it alone required.

**Cross-phase audit.** Phase 1 consumes the published root plan, index, register and inventory and owns all work from A1 through F4 plus baseline measurement, reliability checks, guidance and verification. The source plan and index use the same revised estimate and decision to retain F2.21. No earlier implementation contract, external repository, migration or downstream cleanup is required. The implementation merge leaves the browser witnesses and lower-level checks independently runnable. Future changes must preserve these mappings, extend an existing journey when possible and explain the distinct visible outcome of any new browser row.
