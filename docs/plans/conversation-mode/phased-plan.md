# Conversation mode implementation

[Approved conversation plan](plan.md) · Mission Control · Five independently reviewable merges

Jordan approved the root plan and selected phased implementation and scheduling. The full decision record in the root governs all five phases. An uninterrupted conversation with one session is the default. Optional, cost-disclosed routing can give a session with an announced question one temporary exchange. This replaces the earlier proposal to announce other sessions unconditionally.

## Delivery order

| Phase and guide | Direct code prerequisites | Gross production lines | Result after merge |
| --- | --- | --- | --- |
| [1 · Push-to-talk conversations](phase-1-push-to-talk.md) | None | 1,300 to 1,900 | A running session can take a call, receive released holds and speak its own verified answers. Busy messages can wait. |
| [2 · Working sessions and progress](phase-2-working-sessions.md) | 1 | 750 to 1,150 | Busy agents can be steered when capable. Work events and milestones reach the listener once. |
| [3 · Always-on listening and interruption](phase-3-always-on.md) | 1 | 1,100 to 1,750 | Qualified listeners can detect genuine interruptions and end natural turns. |
| [4 · Spoken answers and confirmation](phase-4-spoken-answers.md) | 2 and 3 | 650 to 1,050 | An ordinary inbox question can be answered and confirmed by voice in either mode. |
| [5 · Optional contextual routing](phase-5-contextual-routing.md) | 4 | 800 to 1,250 | Opt-in routing offers other questions and returns after a single exchange. |

The planning session’s publication is a **direct prerequisite of every task**. Each task also waits for the code merges in its row. Merge the plan, then 1, then 2 and 3 in either order, then 4, then 5. A review, successful workflow or open pull request does not release a merge edge.

## Why five merges

Estimate **4,600 to 7,100 gross lines** added or materially changed across shared contracts, daemon, harness adapters, native listener and dashboard. Exclude tests, fixtures, docs and generated files. Assumes the existing outbox, speech engine, settings, session attribution and recognition stack remain usable. A new acoustic processing dependency or harness-specific attribution work could raise the upper bound. No change to other repositories or hosted service is assumed.

- The first slice keeps controls, speech ownership, one delivery path and marked playback together. A control without an audible verified reply cannot demonstrate a call.
- Phase 2 isolates busy delivery races, interrupted work and proactive announcements from first-call verification. Combining them would make an attribution failure hard to distinguish from an outbox retry.
- Phase 3 has independent native, device and acoustic risks. Combining that qualification with delivery changes would make straight Push-to-talk use wait on microphone trials.
- Phase 4 changes the effect of saying yes. It needs the work and question signals from 2 and playback interruption timing from 3. Bundling it with either risks a second confirmation protocol or incomplete coverage of the two modes.
- Phase 5 adds paid inference, cross-session privacy and return behavior. Keeping it separate makes the single-session guarantee testable without giving anyone permission to transfer speech.

## Decisions against the checkout

At `bc3177da4`, voice capture can feed a focused editor before routing. Queue delivery through `submitSpoken` does not expose manual spoken steering. The Mac listener closes capture during playback and uses a fixed delay. Ordinary answers can auto-submit on a countdown. Existing direct answers verify finals and suppress unconfirmed progress. Each phase changes only its conversation branch.

The managed Voice-filled forms plan, revision 4, describes broader provider fallback than this checkout implements. Use the common decision owner and enabled capabilities at implementation time. Do not depend on the forms UI, a second provider list, Haiku being enabled, a future name setting or an overlay. Measure performance before enabling a new use. The local forms plan is background only. All required provider behavior is recorded here and in the root.

## Shared contracts

**A · One call, one active speaker.** Phase 1 owns a transient Voice coordinator, proposed in `src/server/voice/conversation.ts`. It publishes a compact projection in Voice state. The call identity combines a fresh generation, stable session, work episode and listener owner. Each transition invalidates outstanding claims. Bind capture at physical onset to an immutable turn token including utterance identity, target and the playback job or hold press if any. Compare it again after every await. A guest later changes the active target, never the original return identity.

**B · One delivery.** Phase 1 binds each released turn to its existing spoken outbox identity and verified assistant response. An active request registry is bounded by outstanding calls and cleared on retirement. Phase 2 can choose a live steer for that row. Ending a call cannot delete accepted work or give ordinary rows special privileges. Session identity, receipt evidence and order outrank a reused name. No automatic interruption of agent work.

**C · One speaker queue.** Phase 1 supplies guarded speech admission, job-start and terminal outcomes, interruption, deduplication and a reserved final slot. Phase 2 adds attributed event kinds and a hook for the active session’s ordinary question. Phase 3 reports local interruption against that same job. Phase 4 opens a confirmation window on actual playback start. Phase 5 may temporarily defer delivery of an original speaker’s current blocker or result. Never route unmarked session text or stale playback through another producer.

**D · Audio boundary.** Phase 1 defines the normalized completed-turn and interruption contracts and a listener eligibility check. Phase 3 alone extends the native protocol, grants and acoustic timing. Every producer uses the existing speech manager. Phase 4 consumes timestamps through the coordinator, without reading the microphone or adding timers that submit answers.

**E · Questions and routing.** Phase 4 binds one ordinary input review and answer revision to the active target and emits a terminal outcome. Phase 5 uses that same exchange for a guest. It owns consent, candidate scope and one held clarification. Choosing the current session delivers the held words once. Choosing a guest, by inference or clarification, consumes the turn only to open the question. Neither the held words nor the recipient choice may stage an answer. Phase 4 requires a fresh answer begun after the guest’s question finishes playing, followed by readback and a separate explicit “yes” once readback starts. End and switch take precedence, then bound confirmation or clarification, then optional inference, then ordinary delivery. A control never becomes a message by falling through.

## Parallel work and reconciliation

Phase 1 installs two separate integration points. The delivery side consumes completed turns and publishes work cues. The listener side supplies normalized input and playback events. Phase 2 owns pending turns, work observers and the announcement producer. Phase 3 owns listener protocol, capture gates and the audio adapter. Neither branch edits the other's interfaces or imports its new code. Use separate test files. Document work cues in the spoken delivery section of the Voice guide and audio qualification in its listener section. Keep generated docs derived from source. Reconcile mechanical link or generated index changes on rebase. Either branch must build and run with only 1. Phase 4 verifies both together before arming any answer.

## Coverage and final audit

| Owner | Interview decisions | Additional requirements owned |
| --- | --- | --- |
| 1 | 1.1, 1.2, 1.3, 1.7, 1.8, 2.4, 2.7 | Session controls, preview lifecycle, scoped guidance, name use, Push-to-talk, short marked finals, transcript preservation, silent default |
| 2 | 1.4 | Steer or queue, work start, blockers, progress limit and completion |
| 3 | 2.5, 2.6 | Always-on interruption, endpoint checks and hardware qualification |
| 4 | 1.5, 2.1, 2.2, 3.3 | Ordinary question eligibility, readback and protected decisions |
| 5 | 1.6 as revised, 2.3, 3.1, 3.2, 4.1, 4.2, 4.3 | Explicit cost consent, restricted guest announcements, inference, clarification, return and privacy |

Each phase owns regression tests, documentation and safe rollback of its behavior. The call preview stays off by default and intermediate limitations must be clear. No permanent new user fact is inferred. No extra cleanup release is required.

**Final reconciliation.** Every numbered decision appears once in the ownership table. The approval and scheduling choice belong to this planning session. The parallel branches consume the same input and speech observations from 1 in either merge order. The join at 4 prevents a confirmation against queued audio or an unverified work signal. No phase imports a later deliverable.

## Verification across merges

Every guide names focused tests and a working intermediate state. Use isolated fixtures and fake agents and providers. At the join run both listening modes through work, a correction during readback, and a lost listener. At the last merge compare default and opt-in behavior with identical conversations, including mute, input loss, guest loss and a primary result arriving mid-exchange. Keep acoustic and provider qualification results separate from simulated evidence. Publish no unsupported performance claim. CI covers full suites.
