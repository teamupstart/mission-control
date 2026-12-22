# Factory Droid for operator-started tasks

Give a Mission Control operator a complete coding session on this Mac. From Dispatch they can choose Factory Droid, see the key risk before connecting, select an account model, approve a change in Attention, inspect the result and continue the same conversation after restart. A single default-off preview controls availability. The first release is the managed SDK path.

**Release decision.** A local command running as the daemon user may be able to read and misuse the Factory API key. The operator accepts that residual risk for explicitly launched sessions in trusted checkouts. A successful preview must make the risk visible, keep Mission Control from publishing the secret and prove the real workflow on this Mac.

## Decisions from the interview

| Decision | Adopted answer |
| --- | --- |
| Scope | Prioritize operator-started tasks. Do more where feasible. If one kind is blocked, deliver the others and identify the missing capability. |
| Runtime | A terminal is optional and left to engineering judgment. Keep the existing managed SDK, as with Antigravity. No terminal import, handoff or second driver. |
| Background jobs | Investigate separately. Registration requires proof of a tool-free runner. Failure leaves the provider unavailable without blocking the harness. |
| Isolation effort | Try reasonable native controls and small supported fixes. Do not build a VM, broker or separate worker service for this preview. |
| Release threshold | Ship with the documented possibility of local key access even if reasonable mitigations cannot prevent it. Preserve the remaining compatibility and disclosure checks. |
| Platform and usage | This Mac first. Run one bounded end-to-end scenario once on the standalone daemon and once on packaged Electron. No model sweep or automatic retries. |
| Setup | Group both optional checks under Agent CLIs with actionable remote-host guidance. |
| Permissions | Use existing task-scoped Mission preapprovals only when verified. Leave Droid autonomy off. Route other supported requests to the operator inbox. |
| Opt-in | Keep one flag and warn prominently in Dispatch. No extra setting or separate confirmation dialog. Existing readiness opt-ins alone must never start authenticated discovery or a task. |
| Credential | Use the configured private key in controlled disposable fixtures for both live runs. Probe exposure with synthetic markers only. |

## Review decision

The operator approved revision 1 and selected **Create phased implementation plan**. Write the merge-aware phase guides and schedule their tasks after approval and verification of the expanded bundle. Keep every phase dependent on publication of this plan. The delivery units below describe the work. The [phased index](phased-plan.md) groups conditional work with its investigation so a negative result never launches a provider implementation.

## What remains on main

Baseline `c3ca455a7d0c0b305b211ad6dc549aba52dc7422` matches the inspected remote main. The repository has Pi and Antigravity reference plans and no earlier Droid plan in either plan location. The [original SDK roadmap](https://github.com/teamupstart/mission-control/issues/1945) predates the shipped transport. Keep the existing Node adapter in `src/server/factory-sdk.ts` and its supervised stream-JSON-RPC child. A change to a different SDK is outside this effort.

| Backlog | Evidence in this checkout | Work left |
| --- | --- | --- |
| [Setup guidance](https://github.com/teamupstart/mission-control/issues/2624) and [grouping](https://github.com/teamupstart/mission-control/issues/2626) | Separate family and two optional checks. Current flag promises readiness only. | Move the visible rows, retain IDs, explain key placement, and distinguish presence, compatibility and authentication. |
| [Compatibility and credentials](https://github.com/teamupstart/mission-control/issues/2393) | The release predicate in `src/server/harness/factory-release.ts` always returns false. [Offline evidence](https://github.com/teamupstart/mission-control/pull/2438) found synthetic exposure on Linux. | Measure this Mac, keep update, protocol and lifecycle checks, and replace the absolute isolation condition as specified below. |
| [Interactive Dispatch](https://github.com/teamupstart/mission-control/issues/2394) | Registry, SDK driver, model discovery and a fake-CLI browser path exist. The preview assumes one plain Document. Default-on Editable intent can exclude even that. | Remove the catalog selection deadlock, support task requirements, and exercise the production gate. |
| [Live output](https://github.com/teamupstart/mission-control/issues/2395) and [lost reply](https://github.com/teamupstart/mission-control/issues/2447) | Streaming and tool correlation exist. Transcript finalization clears pending evidence even when append throws. | Repair partial writes and settlement, then check reconnect, tool failure and deduplication. |
| [Scoped MCP](https://github.com/teamupstart/mission-control/issues/2396) and [compaction](https://github.com/teamupstart/mission-control/issues/2397) | Three reporting calls are registered on launch and resume. Native idle compaction has fixture coverage. | Verify task-specific permissions and real tool readiness. Preserve compaction guarantees and identify what remains fixture-only. |
| [Background runner](https://github.com/teamupstart/mission-control/issues/2398) | Prior Linux testing found callable tools despite restrictions. The provider is absent. | Independently retest the effective tool boundary. Document a negative result or implement only the proven path. |

## Operator flow

Today the flag reaches Setup and the production release check blocks account discovery and launch. The new flow starts only from an explicit operator action.

1. **Check the host.** In Settings → Setup → Agent CLIs, show the Droid executable and source, optional key status and Re-check. Explain the daemon account, `MISSION_DROID_BIN`, and a regular, non-symlink, owner-only mode 0600 file named `FACTORY_API_KEY` at the root of `MISSION_HOME` (normally `~/.mission-control`). Use a secret manager or private editor on the daemon host. No secret entry field, shared environment or authentication request in Setup.
2. **Choose Droid.** A compatible task can show the Factory option before an account catalog exists. Selecting it shows the caution below, the selected checkout and an explicit **Load models** action. Keep the warning visible through launch. Disable launch while discovery is missing, failed or stale. Give a specific recovery action for missing prerequisites or incompatible options.
3. **Connect deliberately.** Only the operator’s Load models request starts credentialed discovery for this draft. Show enabled account models, including valid custom IDs, and only supported efforts. Allow Droid defaults. Revalidate pinned selections and effective settings before turn one. Reject silent fallback.
4. **Start and supervise.** Dispatch verifies the operator, preview, runtime, host, repository, selected task requirements, executable and key before reserving a checkout. Bind the native UUID to the assigned worktree, verify settings and tools, then deliver the composed prompt exactly once. Show streaming text and tool outcomes in Conversation. Handle questions, approvals and denials in Attention.
5. **Continue or stop.** Interrupt without losing the conversation. Resume by verified native identity after restart, with the same checkout and scoped tools. Report any failed restore without replay. Stop through normal supervisor cleanup and Registry eviction.

> **Use only trusted repositories and commands.** Droid tools, hooks or extensions running as your account may be able to read and use your Factory API key. Review requested commands and repository configuration before continuing. Revoke or rotate the key at Factory if you suspect misuse.

## Security and release contract

**Explicit supersession.** For this operator-started Mac preview, the interview replaces the part of [issue #2393](https://github.com/teamupstart/mission-control/issues/2393) and the current harness and feature-flag guides that requires proof of zero local child access before enabling Dispatch. Record exposure as observed, blocked or untested per surface. Never describe the credential as isolated on the strength of a private HOME or an empty MCP environment variable. This exception does not approve unattended execution, disclosure through product output, or a tool-capable background runner.

Keep private per-session homes, folder trust, a minimal child environment, the vendor update guard, and the empty key overlay for Mission MCP. Attempt [native sandbox controls](https://docs.factory.com/autonomy-and-safety/sandbox) where supported. Check approved shell, hooks, plugin hooks, project configuration and MCP with harmless markers, active positive controls and non-secret receipts. A tool that never ran proves nothing about its access. Block unexpected extension execution, unverified tool origins and credential leakage through argv, logs, events, transcript, exports, diagnostics or evidence. Keep raw protocol bodies and stderr private. Never send the configured key to a test collector.

Replace the blanket release refusal with a narrow check for tested Mac host, runtime, CLI build and compatible protocol. Keep unsupported combinations closed with an explanation. Detect binary drift before spawn and during owned runs. Phase 3 monitors the pinned executable throughout ownership, including active turns. On drift or lost verification, refuse sends and grants, fail the session visibly and reap descendants. Phase 6 verifies this response with a disposable executable before qualification. A new build requires requalification. Separate missing files, incompatible protocol, invalid credentials, quota or rate limits and generic failures using stable safe signals. A shipped override that bypasses verification is out of scope.

**No ambient authentication.** General catalog reads, refreshes, background caches, flag changes, Setup probes and saved selections must not cause a Factory login or launch. In `src/server/harness/model-catalog-service.ts`, keep Factory out of automatic discovery even when eligible. Use an operator-only, schema-validated request from Dispatch for the scoped lookup. Keep results private to that draft, invalidate on changed inputs, disable or expiry, and ignore late responses. Server checks must stand on their own for direct API, retry and restored state. Do not rely on a client assertion of operator identity.

**Rollback.** Turning the flag off immediately hides fresh choices, invalidates pending discovery, refuses new work and prevents automatic relaunch. Preserve history, stop controls and existing authorized cleanup. Allow the current turn to settle, deny new turns and pending permissions safely, and require a valid preview and verified identity to resume. Do not convert stored Droid sessions to another harness.

## Harness behavior and acceptance

**One eligibility decision.** Extend the existing shared capabilities and server harness owners. Replace the narrow `plainInteractiveDispatch` assumption across `DispatchModal.tsx`, `routes.ts`, `dispatcher.ts`, settings and SDK supervisor checks. Use capability predicates and the actual task options. Return an actionable reason before provisioning when a combination cannot work. Retain existing IDs, other agents’ defaults and SDK fallback for a missing runtime. Explicit terminal selection remains invalid.

**Mission tools.** Use `src/server/mission-mcp.ts` to derive the required calls per task, including operator input, Editable intent, Grill, pinned plan inputs and workflow evidence as applicable. Preserve scoped reporting. Adapt the Factory launch validator and MCP descriptor together. Check the built bundle before spawn, then verify Droid sees exactly the enabled, runtime-sourced Mission tools before prompting on create and restore. Bind identity to session and work episode. Require every original call and preapproval to remain authorized on restart. A revoked action, missing required call or unverifiable scope defers restore before any send. Ignore newly available grants. Never accept spoofed, extra or missing tools. Retain call-level restrictions even where discovery lists only tool names.

| Operator task | Minimum proof before offering it |
| --- | --- |
| Document | One trusted repository, default settings including Editable intent, reporting and operator questions work. A denied edit leaves the file unchanged. |
| Ship and Bugfix | Preserve task instructions, required skills, approval policy, and any selected workflow’s evidence contract. Verify Bugfix can request input. Exercise a local edit and check. No automatic merge. |
| Chat | Verify task creation and dispatch tools against a fixture, retaining all downstream authorization rules. A chat cannot start another Droid session by impersonating an operator. |
| Scout | Submit and reopen an attributed scout artifact. A rejected or missing submission cannot count as success. |
| Plan | Prove the complete registered plan tool set, decisions, save/read, scheduling and publication-context checks with isolated fixtures. Preserve human approval and publication gates. |

Implement the feasible rows independently. Extend to multi-repository operator launches only if every granted root and recovery path can be verified. Assess other parity opportunities such as skill selection, context and mid-session controls against actual support. Record a specific unsupported reason for each gap. Do not drop a requested option or advertise unverified behavior. Keep automatic backlog, scheduled and resident starts, pipelines, ensembles, unattended workflow roles, terminal handoff and generic task defaults outside this trusted launch path.

**Approvals and evidence.** Only preapprove an exact, already-authorized Mission call for the verified server, session, episode and tool. Require a pinned CLI probe proving origin and action binding before any automatic approval. Check the entire request before granting anything. No blanket grant to shells, edits or mixed batches. Deny malformed, replayed, stale, cross-session, timed-out and unsupported requests. Reconnect to one current snapshot. Correlate tools by session, turn and invocation, distinguish progress from result, and show interrupted or unconfirmed work accurately. Publish per-turn usage once, leaving unavailable costs unknown.

**Durable completion.** In `src/server/factory-droid/transcript.ts` and the SDK driver, retain an immutable settled record until a complete append succeeds. Under the single writer, reconcile the append offset and actual bytes on failure. Accept an already complete write once, repair only a verified partial tail and fail visibly on ambiguous contents. Bound retry on finish and close, release descriptors on permanent failure, and emit one terminal outcome without rerunning the prompt. Keep legacy text records readable. Idle compaction requires exact before and after context, a stable ID and no pending turn or request. Never rewrite the display history or infer success from a count of removed messages.

**Cleanup.** Remove a failed fresh home after children drain. Retain the original home on failed resume, normal stop, archival and eviction while recovery or transcript reading depends on it. Preserve session ownership through `Registry.beginEviction`. Exercise disconnect, interrupt races, shutdown, descendant reaping and checkout release without a false success or a second writer.

## Delivery graph

Each row is a proposed review boundary. Arrows mean the prerequisite must be available before its consumer lands. Start independent changes against main. Prefer waiting for a prerequisite merge and branching from refreshed main. Stack only a genuinely dependent diff that needs early review, then retarget and recheck it after its parent lands.

| Unit | Direct predecessors | Reviewable outcome |
| --- | --- | --- |
| A · Setup | None | Optional Agent CLIs rows, remote guidance, flag-off checks and stable family and dependency IDs. |
| B · Transcript | None | Reproduced loss, safe retry and one visible outcome, including partial-write tests. |
| C · Mac compatibility | None | Native marker probes, update and protocol checks, safe diagnostics and a testable compatibility decision. Production launches stay closed. |
| D · Managed tools | None | Task-derived Mission grants, inbox handling, instruction delivery and restored session parity behind the closed release gate. |
| E · Dispatch and qualification | A, B, C, D | Explicit catalog action, supported operator task choices, scoped server checks, built UI and both real Mac runs. Open only qualified combinations. |
| F · Background investigation | None | Independent proof against a pinned CLI in a fresh, non-repository context. Record the result without registering a provider. |
| G · Conditional provider | C, F with positive proof | Only if tool-free execution is proven, integrate the one-shot provider. Otherwise omit this change. |

A, B, C, D and F can start together with separate ownership. Keep B on transcript settlement, C on transport and compatibility probes, and D on launch grants and inbox behavior. Coordinate shared SDK driver edits and refresh from main or serialize overlapping changes before merge. E integrates their contracts. F has no edge to E. A positive finding leads to a separate conditional provider change after both C and F. A negative or inconclusive result ends that branch with documented evidence.

**Background boundary.** Check model-specific built-ins, tool search, scripts, subagents, MCP, inherited configuration, hooks, plugins and skills with both inventory and attempted invocation. A refusal alone cannot establish an empty tool set. If proof fails or remains incomplete, leave `LLM_RUNNERS` unchanged and publish the limitation. If proven, use the same preview flag, require explicit operator provider selection, and add fresh one-shot context, structured output validation, deadline, cancellation, cleanup, typed errors and spend accounting. No background calls follow from the readiness flag alone. No additional paid Factory turns are budgeted here. If needed, record the remaining proof gap.

## How to verify completion

### Offline checks for each change

Use Node 24 or newer and the repository test preload. Target `test/factory-*.test.ts`, Setup, harness catalog, dispatch, Mission MCP and supervisor tests according to scope. Run `python3 test/factory-credential-receipts.test.py` for marker receipts. Start with a failing regression for each defect. Include flag on, off, upgrade from readiness-only, direct API refusal, no unexpected credential reads or network activity, stale settings, invalid model and effort, changed checkout, edited grants, approval timeout and restore without replay.

Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, relevant unit suites and `node scripts/check-doc-links.mjs`. For runtime changes build before smoke. Every visible change needs a built-dashboard Playwright spec, including Setup grouping, warning order, account discovery, unavailable states, selected kinds, Attention and recovery. Extend `e2e/specs/factory-dispatch.spec.ts` with the fake CLI and the real release policy using injected compatibility facts. Keep a separate refusal case for unsupported hosts. Run `npm run build`, `npm run smoke` and `npm run test:e2e` as applicable. Automated suites spend zero model tokens.

### Qualifying a closed candidate

Phase 6 freezes one unpublished candidate manifest covering the source commit, standalone and packaged artifact digests, Mac host and architecture, CLI digest, protocol and scenario version. Keep public discovery and Dispatch denied. Only the private qualification runner can supply an expiring, single-scenario grant to its isolated instance through an inherited private channel. Bind it to the manifest, runtime, fixture state and checkout. The same production gate checks that scope, operator, flag, compatibility and permissions for Load models, launch and the same session’s restart. No public override.

Phase 3 supplies synthetic leak checks for process and child argv, daemon and Electron logs, stdout and stderr, events including SSE, live and saved transcripts, settings exports, diagnostics and evidence. Phase 6 must pass every check using the real pinned CLI on each candidate runtime in separate offline fixtures before introducing the configured key. Missing coverage or any marker in product output blocks both paths.

Only a matching pair of passing live receipts, one per runtime, plus both clean output reports makes the unchanged candidate eligible for public use. Review the pair before adding that exact manifest to the release owner’s approved set outside the measured payloads. Neither qualification grants nor test receipts themselves enable public access. Any identity change resets qualification. The preview flag and all operator checks still apply.

### Two live acceptance runs on this Mac

Use a clean candidate build, a disposable local Git repository, isolated Mission state, private Droid home, controlled PATH and no third-party extensions. Do not touch the running operator daemon, its database or normal worktrees. Use the existing key through a private, short-lived fixture available only to the test account, with cleanup on every exit. Keep credentials out of arguments, shared environment, logs and evidence. Never run the exposure probes with this credential.

1. Run offline package smoke with `scripts/smoke-factory-sdk.mjs` against the staged app. Exercise the same production gate on the standalone build and packaged Electron. Use the isolated grants and frozen manifest above. No fake release override in live runs.
2. On each path, turn on the preview, verify Setup and the warning, load account choices, select one enabled model and supported effort where available, and launch an operator-started coding task in its assigned worktree.
3. Request one harmless tracked-file change and a deterministic local check. Verify streamed output, one real inbox approval, resulting file bytes and tool status, a scoped Mission report and usage where available. Record only sanitized outcomes.
4. Restart the isolated daemon and verify the edit occurred once. Count outbound `droid.add_user_message` writes across both processes in a fixture-owned receipt using only session and turn aliases, sequence and counts. Count every send, including retries with a new ID. Require one send before restart and still one after the same native session, checkout and grants are restored and idle. Then request a harmless action that waits on an unanswered permission. Observe the active turn and pending request, interrupt within 30 seconds and require the interrupt acknowledgement, matching `agent_turn_completed` reason `cancelled`, idle Interrupted state and retired request on that session. Require exactly two sends total. Normal completion, timeout or a missing receipt fails the run. Stop and check descendant and checkout cleanup. Use the same small script once per path, with a ceiling of three prompted turns per path, a finite timeout and no automatic retries.
5. Record build SHA, host and packaging mode, CLI fingerprint and protocol, selected settings, redacted receipts and pass, fail or untested for each capability. Stop on unintended access, potential disclosure, unexpected usage or an ambiguous result. Both the standalone daemon and packaged Electron must pass the same live scenario on the same candidate before either can open the Mac preview. One failed, untested or inconclusive run keeps both closed. Independent fixes can land behind the closed gate. Once both pass, enable each verified task kind independently and leave unsupported kinds unavailable. Fixtures cannot substitute for either run.

### Review and handoff

Run CodeRabbit CLI on the proposed plan and each implementation diff against its actual base. Verify findings against that revision, fix confirmed defects and rerun affected checks. Report any unavailable or incomplete review. Keep feature changes, plan publication and unrelated flake repairs separate. For an intermittent failure, preserve the failing seed, ordering, environment and output, reproduce on clean main, establish cause and demonstrate the repair under repeated equivalent conditions. Open a separate main-targeted PR per confirmed independent flake. A passing retry is insufficient.

Update the feature flag, Setup, security, model, harness and operator guides alongside their behavior. Include the accepted key risk, rollback, compatibility matrix and known unsupported cases. Keep evidence gitignored and register the current proof with the workflow. The planning workflow owns publication. Implementation work starts only after the plan is approved and published. Nothing here authorizes merging, deploying or closing backlog issues.
