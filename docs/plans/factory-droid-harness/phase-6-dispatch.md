# Phase 6 · Operator Dispatch and Mac qualification

Let an operator safely choose, supervise and resume Droid on this Mac with an explicit key-risk warning. Verify the assembled coding experience on both Mac launch paths.

## Entry and scope

Mission Control only. Start after the planning PR merges. Wait for the merge of Phase 1, Phase 2, Phase 3, Phase 4. Read the [root plan](plan.md) and [phase index](phased-plan.md). Integrate Setup, transcript durability, compatibility and Mission grants. Complete [Dispatch](https://github.com/teamupstart/mission-control/issues/2394), the interactive portion of [the roadmap](https://github.com/teamupstart/mission-control/issues/1945) and the remaining live checks. No dependency on Phase 5, generic defaults, terminal mode or unattended launches. This is the final feature phase. Ask once through the attention inbox using “Should this feature get a 'what's new' card?” Add one only on yes.

## Existing contracts

`src/web/components/DispatchModal.tsx` currently requires catalog choices before showing Factory. `src/server/harness/model-catalog-service.ts` can discover every eligible agent during general refresh. The route, dispatcher and supervisor independently narrow eligibility to plain Document. Replace that combination coherently. Keep the approved same-user exposure exception and all other safeguards.

## Implementation order

1. Write failing browser and route checks first. Exclude Factory from ambient catalog discovery and general caches. Add a schema-backed operator-only explicit lookup using `src/shared/protocol.ts`, `src/server/routes.ts`, the existing body parser, `src/server/harness/factory.ts` and the draft model controls. Authenticate the operator at the server. Never trust a body actor. Cancel on close, invalidate on input or flag changes and expiry, and reject late or replayed results. No persisted account selection or new flag.
2. Use shared capability decisions across the picker, API, provisioning, SDK supervisor and retries. Show Factory before models load on an eligible draft. Show the root warning and checkout before Load models and through Dispatch. Bind lookup to the operator and draft inputs and revalidate at launch. Support enabled account and custom IDs, valid effort choices and defaults. Never silently substitute another model, effort, runtime or agent.
3. Wire Phase 3’s local eligibility into the existing release owner for a candidate restricted to the observed Mac builds. Check binary identity, protocol, key and task requirements before acquiring worktrees or starting a turn as applicable. Preserve the independent default-off operator flag, including upgrade from readiness-only. No release bypass in production. Require both Mac runs for release and match Phase 4’s permission proof to the exact CLI digest. An unmatched build gets no automatic grants.
4. Exercise Document with Editable intent on, Ship with workflow evidence, Bugfix input, Chat task tools, Scout submission and Plan’s complete tool set. Check task skills, persona, workflow, pinned inputs and multi-root boundaries against actual grants. Implement all feasible operator rows and explain remaining gaps. Reject unsupported launch options before provisioning. Retain only verified recovery privileges and never replay an interrupted prompt.
5. Turn the flag off during lookup and in a running session. Invalidate further work, decline held permissions, allow settlement and cleanup, retain history and defer relaunch until revalidated. Check retry, stale settings, unsupported hosts and direct API paths. Keep existing agent behavior intact.
6. Update `docs/feature-flags.md`, `docs/harnesses-and-terminals.md`, `docs/security.md`, model and operator guidance. State the change from issue #2393, the actual key risk, native mitigations, rotation, disabled behavior, supported host matrix, measured versus fixture-only capabilities and rollback. Preserve Phase 5’s independent runner conclusion.

## Verification

Run `node --test --import ./test/setup-state.mjs --import tsx test/factory-*.test.ts test/harness-model-catalog.test.ts test/browser-model-catalog.test.ts test/dispatcher-runtime.test.ts`. Extend `e2e/specs/factory-dispatch.spec.ts` and Setup coverage with active and refused paths. Inject host facts in offline fixtures, exercise the real policy and assert no authentication on ordinary refresh. Test reconnect, approval and denial, timeout, stale answers, usage, idle compaction with exact stats, original UUID and checkout after restart, shutdown and cleanup. For each enabled kind, drive the actual picker through public Dispatch, verify its attributed result and reject an unsupported combination. Repeat Phase 3’s disposable mid-turn replacement through the supervisor and observe the failure in the dashboard, no further sends or approvals, child cleanup and blocked relaunch until requalification. Run `npm test` with the required macOS Electron permissions.

### Live runbook

Use `npm run build`, `npm run smoke`, a locally staged packaged app and `node scripts/smoke-factory-sdk.mjs` with that app path. Use isolated state and fresh repositories on this Mac, clean PATH, private homes, no third-party extensions and no live operator daemon changes. Provision the configured key privately only in these trusted fixtures, remove any temporary copies on every exit and keep it out of arguments, output and artifacts. Do not run exposure probes here.

1. Once on the standalone daemon and once on packaged Electron, follow the same root scenario. Verify the actual candidate build, flag, warning, explicit lookup, account choice, autonomy off, pinned settings and assigned checkout.
2. Ask for a harmless tracked edit and deterministic check. Verify one real inbox approval, file bytes, tool result, scoped report and streaming. Record only safe metadata and measured usage.
3. Restart the isolated daemon. Count outbound `droid.add_user_message` writes across both processes in a fixture-owned receipt using only session and turn aliases, sequence and counts. Count every send, including retries with a new ID. Require one send before restart and still one after the same native session, checkout and grants are restored and idle. Then request a harmless action that waits on an unanswered permission. Observe the active turn and pending request, interrupt within 30 seconds and require the interrupt acknowledgement, matching `agent_turn_completed` reason `cancelled`, idle Interrupted state and retired request on that session. Require exactly two sends total. Normal completion, timeout or a missing receipt fails the run. Stop and check descendant and checkout cleanup. Bound each run to three prompted turns and a finite deadline. No automatic retry or model sweep. Stop on unexpected access, spend, disclosure or ambiguity.
4. Record tested commit, host mode, CLI digest, protocol and sanitized outcomes. A failure or gap on either runtime blocks release on both. If fixes change the tested candidate, report the proof gap and seek a new live budget before additional turns.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

Both the standalone daemon and packaged Electron must pass the same live scenario on the same candidate before either can open the Mac preview. One failed, untested or inconclusive run keeps both closed. Independent fixes can land behind the closed gate. Once both pass, enable each verified task kind independently and leave unsupported kinds unavailable. Distinguish a blocked run from a pass and explicitly report any incomplete acceptance. The supported matrix, operator warning, rollback and verifiable end-to-end receipts are the handoff.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Unit E consumes 1 through 4 exactly. Phase 5 neither authorizes nor blocks this path. Retain the common SDK and Registry ownership, one flag, two-run ceiling and no generic automatic dispatch.
