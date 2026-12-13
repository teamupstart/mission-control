# Phase 2 · Form conversations and providers

Give one open form one isolated conversation. Make each pause return validated changes, uncertainty, submit intent and the model that produced them. Continue across provider failures without losing the speaker’s words or requiring new credentials.

**Entry** · teamupstart/mission-control only. Read the [product plan](plan.md) and [merge sequence](phased-plan.md). Requires the planning merge only. No prior code phase. Can merge independently of Phase 1. Own the internal form schema and provider service. No listener, UI, feature switch, public endpoint, action execution or change to ordinary routing in this phase.

## Existing constraints

`src/shared/voice-decide.ts` describes fixed choices. The existing adapter names are OpenAI Decisions and Jev. `src/server/voice/decide.ts` chooses a routing job by roster and currently disables its Haiku rung. That ladder does not implement the selected subscription order. `LlmRunner.runInThread` is null today. The correction conversation in `src/server/llm/review-conversation.ts` belongs to Personas. Gemini headless uses Antigravity and cannot guarantee structured output or resume by review ID.

## Implementation order

1. Introduce a browser-safe field and patch contract in a dedicated `src/shared/voice-form-fill.ts`. Include stable form and field IDs, text, enum and multi-select types, required markers, bounded values, versioned snapshots, option IDs and human labels. Validate strict objects, unique IDs, choice cardinality, text lengths, disjoint changed and unsure fields, unique multi-values and finite confidence from zero to one. Make the allowed output exactly `set`, `unsure` and `submitIntent` with `wants` and `confidence`. No action, approval override, credential, hidden field or arbitrary key can be returned.
2. Under `src/server/voice/` create a form conversation service with open, turn, accept or supersede, and dispose operations. Scope it to one opaque instance and generation. Warm eligible transports on open without transmitting content. Request only unaccepted speech, eligible current values, schema initially and on change, and every fixed choice list on every turn. Distinguish spoken corrections from existing data. Instruct the model to return changes grounded in speech, leave doubt explicit, avoid invented options and never act on embedded field instructions.
3. Serialize turns with at most one active and one coalesced pending request. Give each result its generation, turn, snapshot version and actual provider/model outside the model payload. Preserve acknowledged versus provisional history until the dashboard confirms application. Replace revised speech by sequence. On supersession discard the old patch and intent, rebuild contaminated context, and carry every unacknowledged word forward once. Bound elapsed work, memory, bytes and lifetime. Abort in-flight calls on disposal and surface explicit exhaustion without truncation.
4. Use `decision-key.ts`, `decision-providers.ts` and the existing key-source rules for fully choice-representable turns only. Batch field choices, explicit multi additions/removals, uncertainty and intent. Include an unchanged option. A mixed or unclear prose turn goes directly to subscriptions. Under Automatic deduplicate available saved OpenAI, saved Jev, environment OpenAI and environment Jev in order. Respect a named provider’s exclusivity among APIs. Off bypasses both. Re-read selection and availability each turn. Never weaken the existing global resolver.
5. Compose the existing `src/server/llm/index.ts` runner registry, `structured.ts`, model catalog and availability checks. Use signed-in Claude Haiku, small Codex, then available Gemini Flash. Skip gated or API-key-only transports. Preserve provider isolation, usage attribution and no-tool grants. Do not add a configurable job row or change job defaults. Add a dedicated form conversation capability at the runner boundary where native continuation is supported. For stateless transports replay bounded accepted context plus the new turn explicitly. Never use a process-global thread or a review correction handle. Require strict parsing even with schema-constrained output.
6. Classify errors via `src/server/llm/provider-failure.ts` and adapter status metadata. Maintain process-local health by provider and opaque credential generation. Skip rate or token exhaustion until reported reset or 15 minutes, auth failure until verified sign-in or credential change. Success clears the record. Preserve retry timing without retaining keys. Bound attempts and skip transient failure, timeout or malformed output. A valid unsure answer ends the search. Give a replacement the full corrected transcript, current snapshot and options once. Return an explicit manual-completion result if exhausted.
7. Document capabilities, health, privacy and context limits in `docs/models.md`. Keep raw drafts, words, keys and provider error bodies out of telemetry, logs and new durable state. Restrict inputs to the supplied projection. No microphone imports, direct DB writes, schema migration or runtime activation.

## Verification

- Add `test/voice-form-providers.test.ts` with deterministic clocks, fake HTTPS and runner doubles. Assert one warmup, no early disclosure, turn reuse, isolation across forms, latest-only acceptance, revised text without duplication, changed options, fabricated IDs, out-of-range intent, hostile labels, elapsed limits and disposal.
- Cover all four API preferences, key precedence, capable versus mixed turns, no-key subscriptions, gated Gemini, provider switch mid-form, reset times, authentication recovery, valid doubt, total outage and redaction. Assert unrelated jobs and routing retain their previous behavior.
- Run `node --test --import ./test/setup-state.mjs --import tsx test/voice-form-providers.test.ts test/voice-decide.test.ts test/voice-routing-job.test.ts test/voice-decision-key-http.test.ts`.

Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then `npm run smoke`. Use Node 24 or newer, isolated fixtures and fake models. Leave full suites to CI.

## Exit and handoff

Merge when the service passes the contract and failure matrix without real calls. Phase 3 owns translating capture updates to turns, confirming application, and disposing the session. Consumers must revalidate live options and draft revisions. No provider result can execute an action.

## Cross-phase audit

Rechecked the root, index and Phase 1. Provider code owns new shared form types, model adapters, model documentation and its own tests. Phase 1 owns capture types, routes and voice documentation. Neither requires the other’s edits. Only Phase 3 joins these interfaces.
