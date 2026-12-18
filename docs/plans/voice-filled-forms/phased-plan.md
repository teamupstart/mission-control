# Voice-filled forms · Implementation sequence

The [approved product plan](plan.md) records both interviews and Jordan’s selection of phased implementation. All work lives in teamupstart/mission-control. Each row is one independently reviewable pull request. The planning pull request must merge before any row can start.

## Size and merge order

Estimate **4,100 to 6,050 gross production lines** added or materially changed, excluding tests, generated outputs and documentation. This assumes existing recognition, runner transports, UI controls, review authorization and actions remain reusable. The largest uncertainty is reconciling partial speech across two listener implementations and preserving context across providers. No new service, database, credential store or model training is included.

| Merge unit | Direct code prerequisites | Lines | Exit |
| --- | --- | --- | --- |
| [1 · Speech activity and capture](phase-1-capture.md) | None | 600 to 900 | An authenticated stream reports pauses, corrections and deadline coverage independently of display. |
| [2 · Form conversations and providers](phase-2-providers.md) | None | 850 to 1,200 | Qualified subscription adapters and isolated turns produce validated patches with bounded fallback. |
| [3 · Live Dispatch drafts](phase-3-dispatch.md) | 1 and 2 | 1,150 to 1,600 | Explicit opt-in opens and fills a real draft. Submission remains manual. |
| [4 · Voice submission and correction](phase-4-submission.md) | 3 | 550 to 850 | Dispatch submits exactly once through its enabled action. |
| [5 · Inbox answers and approvals](phase-5-inbox.md) | 4 | 700 to 1,050 | One eligible pending review receives the intended answers. |
| [6 · Settings and Achievements](phase-6-navigation.md) | 5 | 250 to 450 | Voice reaches a control or page without mutation. |

**Graph.** Planning merge gates all six directly. Run 1 and 2 concurrently in either order. Both must merge before 3. Then merge 3 → 4 → 5 → 6. No stacked branches or extra transitive task edges. Within 6 add Settings first, then Achievements. Use Claude Opus 5.5 or higher for UI work in 3 through 6.

**Why six.** The two independent components each have a separate test harness and failure boundary, native capture timing versus authenticated model execution. Merging either into the dashboard work would couple platform and provider faults to a large UI change. The third unit proves the complete draft loop with no automated side effect. The fourth isolates time-sensitive authorization and duplicate prevention. The fifth exercises a different authority, the existing Inbox resolver. The last two destinations share one read-only adapter and remain together. They follow Inbox to preserve the chosen rollout and rely on its distinction between deliberate selection and automatic focus in the shared target resolver.

## Findings and decisions

- **Capture.** At `bc3177da4`, overlay samples can be hidden or truncated and final delivery can wait for key-up. Use verified activity before display filtering. The existing direct-hold check skips Always-on. Phase 1 supplies positive deadline coverage for each supported mode. Phase 4 blocks automatic delivery without it. Keep normal speech segmentation intact.
- **Providers.** The existing Jev and OpenAI Decisions adapters answer bounded questions. Use the first whole-patch-capable provider, Automatic-only cross-API fallback and the signed-in subscription order. The ordinary voice routing ladder and Persona resume semantics are separate. Neither supplies a general persistent form thread. Phase 2 must verify each production adapter against fake endpoints before admitting that transport.
- **Dispatch.** Phase 3 declares `optIn: true`. Enable all cannot authorize voice fill. Verify the shipped flag row and live changes in a second window without reloading. The primary button changes with dependencies and the draft outlives the modal. Resume visibly, edit only repository, description, kind and explicit free-entry labels. The illustrative fixed label list is superseded. Keep native validators and advanced fields.
- **Speech.** A leading keyword outside editors owns the capture. Standalone commands drain the prior phrase. Inferred intent uses the same visible countdown across eligible targets. A stop disarms delivery, idle cancel closes, a correction restarts the window and a manual edit invalidates the action.
- **Inbox.** Pin the deliberately focused or sole eligible form. Existing plan events and five-second tokens are specific to plan decisions. Preserve them. Only an exact, separate checkbox command or manual action can extend approval to future bundles alongside current approval.
- **Navigation.** Settings search can execute toggles. Use only its visible destination metadata. Open Achievements last, with its existing visibility checks. Both targets exclude submission.

## Contracts and ownership audit

| Owner | Stable output | Consumer rule |
| --- | --- | --- |
| 1 | Capture identity, monotonic order, cumulative words, pause, release and invalidation | 3 translates captures into turns. 4 waits for complete onset coverage and the outcome of any earlier speech. No model or form data in capture types. |
| 2 | Field schema, turn and patch validation, provider identity, isolated conversation lifecycle | 3 supplies snapshots and accepts results. 4 alone interprets intent as an action. No microphone types in provider code. |
| 3 | Feature gate, opt-in registry, exclusive owner, draft revisions, UI feedback, Dispatch mapping and existing action descriptors | 4 adds execution. 5 and 6 register targets without intercepting raw speech a second time. |
| 4 | Local command grammar, countdown, queued send, single-use execution and cancellation | 5 supplies review eligibility and action handlers. No bypass for approvals. |
| 5 | Selection provenance, pending review binding, input and decision adapters, explicit standing checkbox | 6 reuses deliberate selection for ambiguous destinations without consuming review state. |
| 6 | Navigation-only registration, Settings anchors and Achievements route | No general voice writes to settings and no implicit opt-in of other panels. |

No phase adds a persistent transcript or a second draft store. Use existing configuration, credential storage, validators, runtime gates and daemon ownership. The first two phases expose tested internal capabilities only. Production activation begins in 3 only after an explicit choice with Voice on. Later changes extend one preview. Default-on and retirement are separate releases.

**Final reconciliation.** Checked all 13 interview answers, the selected follow-up and the four rollout targets against the owner rows. Phase 3 reserves standalone send commands while only manual submission is available. Phase 4 enables them using the same matcher. Phase 5 obtains its plan token after timing checks. Phase 6 exposes no submit action. The independent pair has separate source, test and documentation ownership. All six merge with their own verification and no deferred repair. The first validation repair clarifies Phase 1’s deadline proof consumed by 4, Phase 2’s adapter tests and Phase 3’s opt-in coverage. Task paths and the dependency graph stay unchanged.

## Verification before each merge

Follow each linked guide’s focused cases. A new test filename is a proposed deliverable. Run Node 24 or newer with the repository preload, isolated fixtures and fake providers. UI phases require a real built-dashboard Playwright run with labeled controls, modal inset checks where applicable, narrow and wide layouts and keyboard access. Include command results and gitignored evidence with each change. Use CI for full suites.

At the end, exercise a single sequence through the existing dashboard. Dictate into an editor, open Dispatch outside it, correct a field during a fallback, stop a countdown, submit once, answer the intended Inbox card, navigate to a setting and open Achievements. Assert zero stray messages, extra launches, unintended approvals or setting writes. Disable either parent gate mid-turn and repeat ordinary dictation and existing Inbox commands. No follow-up cleanup is required to make an intermediate merge operable.
