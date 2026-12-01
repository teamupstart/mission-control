# Implementation phases for spoken replies

The operator approved the root behavior in revision 1 and chose dependency-linked implementation. The source of truth is [the root plan](plan.md), including the later clarification allowing two sentences within 25 words and Questions only as the default. This bundle supersedes revision 1 for implementation instructions and preserves its product decisions.

## Merge order

[Planning bundle](plan.md) → [Inbox announcements and speaker identity](phase-1-inbox-and-speaker-identity.md) → [Direct spoken answers](phase-2-direct-answers.md) → [Work acknowledgments](phase-3-work-acknowledgments.md).

Every implementation task also waits directly for this planning session’s publication by merge. The only direct implementation prerequisites are Phase 1 for Phase 2 and Phase 2 for Phase 3. There are no parallel implementation phases. All three are Mission Control UI tasks and require Claude Opus 5.5 or higher.

## Sizing and boundaries

Estimate 1,150–2,000 gross added or materially changed non-test lines. This assumes the existing local synthesizer, supported listeners, session registry, review and report stores remain the owners. Phase 1 is about 550–900 lines for identities, configuration, inbox producers and recoverable playback. Phase 2 is about 400–750 for authenticated correlation across delivery paths, answer intent and a structured final reply. Phase 3 is about 200–350 for work-start evidence, final-reply reuse and coalescing. Estimates exclude documentation and tests.

Phase 1 is usable for inbox speech before a harness can identify which request an answer belongs to. Combining it with the cross-harness attribution work would couple listener recovery and migration verification to every sender. Phase 2 delivers independently useful direct answers. Phase 3 depends on its final-reply identity and adds the more demanding steering and overlapping-turn acknowledgment cases. Implementing both concurrently would give two changes ownership of final-response playback. Every phase includes its own browser tests, documentation and migration checks.

## Contract and coverage ledger

- Phase 1 owns shared controls, built-in voice identity, inbox events, availability/privacy gates, scheduler, capture suppression, deduplication and recovery. It establishes producer-neutral source, event and final-slot keys. Primary root acceptance IDs A3, A4, A7, A8, A9, A10 and A11. Later producers supply fixtures to those same contracts.
- Phase 2 first proves correlation on each supported CLI, SDK and extension path. It owns durable pre-delivery IDs for all acknowledgment-capable operator messages, including ordinary typed work, as well as request intent and direct-answer eligibility, verified attribution, structured answer text and the final slot keyed by recipient and originating request. Phase 2 owns final acceptance for A2. Before merge it also verifies the direct-answer cases of A1, A6, A9–A11 and A12: settings and opt-outs, attributed final replies, speech limits, playback and recovery, and the composer-to-reply UI flow. These checks exercise the shared contracts owned by Phase 1 (A9–A11) and feed Phase 3’s integrated verification (A1, A6 and A12). Phase 3 consumes this contract without introducing another final slot.
- Phase 3 owns start/completion policy and the integrated five-control UI/defaults, including the final two opt-ins. Phase 3 owns final acceptance for A1, A5, A6 and A12. It adds the acknowledgment cases and verifies the five controls, the shared answer/completion slot and the combined UI across all three phases.

## Verification and handoff

For each phase verify test worker isolation, legacy state, feature-off behavior and end-to-end UI actions using fake harnesses. Preserve existing speech and resident suites. The last phase exercises all root acceptance IDs together. Read each phase’s focused commands, plus the repository gates in AGENTS.md. The implementation PRs carry their own runtime evidence. This planning bundle supplies designs and acceptance criteria only.
