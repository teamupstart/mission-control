# Phase 5 · Optional contextual routing

[Approved plan](plan.md) · [Implementation index](phased-plan.md) · Mission Control only

**Entry.** The planning session has published these guides. Wait for [Phase 4](phase-4-spoken-answers.md) to merge. Read the root decisions and shared contracts first. The checkout owns implementation details. Preserve the approved outcomes and explain deviations in the pull request.

## Outcome and scope

Make contextual recipient routing a deliberate, optional expense. With it off, Finch is the only session in the call. With it on, “What does he need?” following a spoken alert from Steve can give Steve one question. Afterward the operator hears “Back to Finch.” Own revised 1.6, 2.3, 3.1, 3.2 and 4.1 to 4.3. No arbitrary fleet targeting, continuous model evaluation, cross-session transcript sharing, recursive handoffs, approval delegation or new provider credentials.

## Consent and transfer

1. Add default-false `voice.conversationRouting` at the Voice config owner. Extend shared config and patch schemas, `src/server/voice/config.ts`, the existing config route and `VoiceSettingsPanel.tsx`. Register a searchable setting under Voice with shared validation, mutation effects and an explicit operator-only enable policy in `src/server/session-settings-protected.ts` or its successor. Explain provider, eligible fallback, text sent, potential API charges or subscription usage, latency, and how to turn it off before opt-in. A default, provider key, settings import, restore, preview rollout or session tool must never enable it. Guard restore at the settings backup owner and test live reload. Old config reads false. Use existing app config storage. Update settings inventory and privacy documentation.
2. Observe fresh filings through `voice/inbox-port.ts` and `voice/announcements.ts`. Default off suppresses other speakers and makes zero recipient calls, even with keys. With consent, announce only new permitted attention requests between turns. Respect source mute, private wording, eligibility and current state. No report chatter or backlog replay. Defer while capturing, answering, clarifying or speaking. Only a heard announcement for a still-open ordinary question can add a guest candidate. Exclude approvals and plan choices from voice answers. Bound recent candidates by freshness and count, invalidate on revision or loss and never expose private details to a provider.
3. Extend the coordinator after local control and confirmation handling. A name in a sentence alone leaves the words with Finch. Without an announced candidate and a plausible reference to that exchange, deliver directly. When a change is plausible, send the utterance, minimum necessary recent spoken context and opaque choices for current or eligible announced sessions to the shared decision owner. No new background streaming. Use typed choices, strict membership, confidence, explicit uncertainty, cancellation and a short measured time budget. Respect provider selection, health, permission and supported runners. Keep valid uncertainty terminal. Do not enable disabled fallback models or routinely wait through the five-second general routing budget.
4. Recheck the captured candidate set, generation, question, active identity and consent after the result. If Finch is chosen, send the held words once through contract B. If Steve is chosen, by inference or clarification, consume the turn only to open his question. Neither the held words nor the recipient choice may stage an answer, even when they match an option exactly. Play Steve’s question and wait for a fresh answer begun after the guest’s question finishes playing. Have Phase 4 read it back and require a separate explicit “yes” once readback starts. Never send acceptance chatter as an independent work request. If no valid confident decision arrives, retain the original utterance under one expiring in-memory token. Ask “Finch or Steve?” with distinct alternatives. A local spoken choice consumes the token once. On ambiguity ask again within the same bound. Drop expired, cancelled, invalidated or superseded words with an explanation. Never route them by default or allow a late answer to win.
5. Keep one return target and one active speaker. Suspend primary audio and scope guidance to the guest question. Use Phase 4’s ordinary review owner, allow clarification and correction, block nested offers and unrelated dispatch. On confirmed resolution, dismissal, expiry or guest loss retire guest audio, invalidate its captures, recheck the original identity, announce the return and surface only a still-current blocker or result. If the original session is lost, end safely. An explicit “talk to” replaces both targets. Hang-up, mute, detected call or lost connection ends everything. Withdrawing consent cancels pending decisions and returns to a valid original speaker without submitting or forwarding any held text.
6. Revalidate playback, active generation and permissions on every transition. Expose current speaker in both layouts using the existing projection. Keep decision controls in the inbox. Clean up timers, context, candidate lists and request references. Keep diagnostics to aggregate counts and timing. The Phase 3 completeness check has a separate purpose, cost disclosure and test counter.

## Exit and handoff

Verify the default and opt-in paths side by side through real UI with fake providers and agents. Update Voice, settings inventory, privacy and feature guidance, including how to opt out. Before enabling automatic handoff for a provider, qualify it on held-out dialogues with ambiguous pronouns, mentions, overlapping needs, unavailable sessions and changes of mind. Record sample counts, recipient calls per turn, latency distribution, abstentions, correct handoffs and wrong deliveries. Require zero wrong sends in that set and report coverage so universal abstention cannot masquerade as success. Keep unqualified providers on explicit clarification. Automated tests must spend no model tokens. Report any unavailable real-provider evidence as a qualification gap.

## Focused verification

Use Node 24 or newer. Add the new suites named below, or extend equivalent focused coverage. Use the repository preload, fake harnesses and fake providers. Inspect the built dashboard in both layouts where applicable. Read `e2e/README.md` before writing specs.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-conversation-routing.test.ts test/voice-decide.test.ts test/voice-decision-key-http.test.ts test/voice-config-http.test.ts test/session-settings-inventory.test.ts test/typed-settings-owners.test.ts test/mcp-settings.test.ts test/settings-backups.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- voice-conversation-routing.spec.ts voice-decision-key.spec.ts voice-flag-and-settings.spec.ts voice-conversation-answers.spec.ts
node scripts/check-doc-links.mjs
```

Exercise both listening modes, two windows, absent settings, backup restore, unauthorized enable, opt-out in flight, direct controls, early yes, suppressed notifications, unannounced agents, ambiguous names, timeouts, duplicate replies, withdrawal, guest loss and primary completion while away. Verify no transcript leak in fake provider bodies and no extra task delivery. Recheck a single-session call from start to hang-up with the optional preference off.

**Focused case in both modes.** After “Steve has a question”, hold “Use Postgres” on an uncertain result. Ask “Finch or Steve?” The operator says “Steve”. Play “Which database should I use?” with Postgres among the choices. Assert that neither the held words nor “Steve” staged an answer, started a readback, sent a work message or resolved the review. Silence leaves it open. A fresh “Use SQLite” triggers only the SQLite readback. An explicit “yes” during that readback commits SQLite exactly once. Repeat with “Finch” as the recipient and assert one delivery of “Use Postgres” to Finch and no guest exchange.

## Cross-phase audit

Phase 4 provides the sole confirmation owner and terminal outcome. Under contract E, the handoff consumes the earlier turn and Phase 4 alone stages the fresh answer. The guest path consumes Phase 2’s deferred result check and the listener timing inherited via 4. The final policy supersedes unconditional guest announcements. All twenty-one decisions have one accountable phase in the index. No later work is required to restore the original session or protect ordinary Voice.
