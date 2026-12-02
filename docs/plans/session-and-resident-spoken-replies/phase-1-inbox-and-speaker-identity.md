# Phase 1. Inbox announcements and speaker identity

## Outcome and entry

After the planning bundle merges, deliver the first usable slice in Mission Control. An operator who enables the preview can hear a new question or report in the originating speaker’s voice and silence it globally or per source. This phase requires no implementation predecessor. Message answers and work acknowledgments follow in later phases.

## Implementation order

1. Extend the existing Voice feature registry and schema with a separate default-off preview and additive preferences. Place inbox question/report switches (both initially on) and private announcements (initially off) beside the existing playback master in VoiceSettingsPanel. Use the existing voice-config owner and setting-onboarding contract for stable keys, protected writes, validated patch effects, snapshots and live sync. Show what can be heard nearby. Keep the historical routing/sample voice untouched.
2. Extend resident revision storage, routes and ResidentProfileEditor with a ten-voice picker and the catalog from src/shared/voice-models.ts. Allocate persistent session voice identity and per-source mute in daemon-owned state. Backfill lazily once, transactionally, keyed by durable session or resident identity. All IDs are eligible even if the model is absent. Older resident launches lacking a voice resolve a stable default once and pin it. A profile voice edit applies next launch. Source mute applies live. Expose session mute in its UI, and resident mute in the resident UI. Protect concurrent edits with existing revision and scoped mutation conventions.
3. Add a daemon-owned announcement operation accepting source/run identity, logical event key, category, priority, expiry and a bounded text supplier. Enforce length, availability, privacy and mute before synthesis and handoff. Use at most two sentences and 25 words across the complete plain-text line. Replace unsafe, overlong or missing topics with generic language. Keep content out of persistent claims and diagnostics. Reserve independent start and shared final key shapes for later producers.
4. Extend src/server/voice/speech.ts and state.ts to target the source’s exact neural ID while retaining the existing global target for ask and audition. Reuse bounded jobs, stop, holds, listener acknowledgment and capture grants. Extend purpose validation and recovery for previously stored holds as well as new jobs. Serialize all playback. Finish the active line, prioritize interactive jobs at the next boundary, and recheck state before offering audio. Respect manual mute, detected calls, master off, feature off and source mute. Drop obsolete or disabled jobs, stop affected active jobs and never replay on unmute. Push-to-talk release and the player’s own capture hold are not manual mute. Keep the text visible and expose model/target failure in the UI.
5. Couple durable deduplication to canonical producer writes, including stable operation identity across retries, and atomically record the playback claim before any listener can receive output. A bounded retry is eligible only for fresh work provably before handoff. A crash with an uncertain claim is silent after existing holder recovery. Use a ledger retention rule consistent with producer replay. Avoid persisting speech bodies or adding an SSE-driven second scheduler.
6. Extend src/server/reviews.ts and src/server/reports.ts at successful filing/publication. Key renewed decisions by their new revision and reports by root ID. Obsolete questions drop, private mode uses generic wording, unseen report replacements refresh pending content and previously announced report chains stay quiet. Publish-as-scout, view, reminders and inbox snapshot are silent. Update docs/voice.md and docs/residents.md with available controls and fallback behavior.

## Verification and exit

Primary A3, A4, A7–A11. Cover all ten IDs, legacy/session restore, active and next resident launches, privacy flip after synthesis, missing model and listener, two windows, report replacement and a call starting mid-line. Fault-inject before and after the first possible audio handoff. Verify capture closes before audio and delayed capture cannot route synthesized words. Use fake synthesis/fixtures and supported macOS and Linux listeners. Add Playwright coverage for every control, resident editor and inbox-to-playback flow.

Run from the root with Node 24+, including the new focused tests alongside these baselines:

- `node --test --import ./test/setup-state.mjs --import tsx test/voice-speech.test.ts test/voice-speech-http.test.ts test/voice-config-http.test.ts test/reports.test.ts`
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke` and `npm run test:e2e` with the matching Playwright browser installed.

Merge when the two inbox categories work end-to-end and disabling the preview restores prior playback behavior. If infrastructure has no audio device, use the listener protocol fixture for deterministic claims and document any hardware gap.

## Downstream contract and audit

Phase 2 can submit source-bound interactive audio to the existing manager, subject to the same length, policy, claim and priority rules. Phase 1 owns the admission API and all listener interactions. No downstream producer may hand audio to the listener directly. The resident profile revision pins voice while the mute resolves live. This separation agrees with the resident launch contract and avoids changing a current speaker during a profile edit. Report-root claims deliberately differ from actionable revision claims for questions. Neither source uses the message ID of the latest session turn.
