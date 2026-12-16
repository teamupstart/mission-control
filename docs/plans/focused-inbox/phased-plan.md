# Focused Inbox implementation guide

The operator approved [A quieter Inbox with the full answer in reach](plan.md) and selected phased implementation. This index and its five guides apply to the Mission Control repository only. The root owns the goals, the guides give a proposed implementation route. Preserve the goal if the code moves and record any deviation and reasoning in the corresponding pull request.

## Size and merge order

Estimate **3,200–5,250 gross production lines** added or materially changed across shared schemas, SQLite, daemon services, the MCP bridge, voice paths, React and styling. Tests, documentation and generated output are excluded. This assumes reuse of the current inbox fold, report chains, voice managers, model adapters and existing settings owners. A new provider or speech engine is outside scope.

| Guide | Direct code prerequisite | Production lines | Primary responsibility |
| --- | --- | --- | --- |
| [1. Written detail and Inbox controls](phase-1-controls.md) | None | 450–750 | settings and Report guidance |
| [2. Verified speech and held playback](phase-2-delivery.md) | Phase 1 | 650–1,050 | delivery and read evidence |
| [3. Conversation summaries and unread actions](phase-3-summaries.md) | Phase 2 | 850–1,350 | local grouping and snapshot reads |
| [4. Linked Reports and additional details](phase-4-reports.md) | Phase 3 | 500–850 | Report association and actions |
| [5. Automatic summaries with provider safeguards](phase-5-automatic.md) | Phase 4 | 750–1,250 | optional enrichment and opt-out |

**Graph.** Planning publication by merge → every phase. Code merges follow **1 → 2 → 3 → 4 → 5**. One concurrent task per wave. Each task has the planning session as a direct prerequisite and just the preceding phase as a code prerequisite, if present. A passed review, approved plan, open PR or completed workflow cannot release the merge dependency. No other repository or attachment is required.

- Phase 1 delivers usable settings, individual previews and prompt changes under one preview gate. Separating it from speech isolates settings restore and prompt compatibility from the timing-sensitive playback changes.
- Phase 2 uses that gate and style surface, and establishes the verified final, conversation identity and conditional handling semantics used by Phase 3. Mixing that work with aggregation would obscure which event consumed an original.
- Phase 3 owns selection, count parity and a safe batch action. Phase 4 needs its actual visible membership and action transaction boundary. They cannot independently change what the same Reply is counted under.
- Phase 4 moves associated Replies out of the ordinary grouping projection. Phase 5 must consume that result to prevent sending attached, hidden or stale material to a model. Provider isolation and cancellation need a separate review and a working fallback that already ships.
- Five vertical changes keep the existing application usable after each merge. Do not ship a placeholder toggle, unlabeled disabled action, unguarded new route or temporary second read store. Gate exposure and update documentation as behavior lands. The repository’s later promotion and retirement process remains separate from these preview changes.

## Decisions and ownership audit

| Owner | Root outcome and adopted decisions | Acceptance ownership |
| --- | --- | --- |
| 1 | Machine-level controls and mutes, quick access, voice plus inherited follow-ups on fresh setups, saved values kept, one written preference for previews and future Reports, normal chat and speech independent, proactive Reports only on request or for review. | A5 for initial settings, migration and access. Establish accessibility patterns for all controls. |
| 2 | Retain material verification and action details. Suppress the written duplicate after proven complete speech only under `unspoken`. Retain one original under `always`. File failures and holds now even when a Report binds. Phase 2 owns the D1 preservation guard. Held playback can handle only its own proven duplicate with `unspoken` at both points. Per-source reasons, expiry and draft protection. | A1 and A2 including native, conversation, restart and legacy paths. |
| 3 | One locally updated summary for the same session and conversation, including existing unread items only. One count and explicit snapshot read, individual originals, evidence, actions, session history and accessible navigation. | A3 and A7 for the shared experience, including cross-window parity. |
| 4 | Pair the originals preserved by Phase 2 only with verified correlation. Own joint reads, independent authorized standalone Reports, version and notification behavior. | A4 with overlapping A1 policy cases and regression coverage of A3 and A7. |
| 5 | Optional automatic enrichment defaults on with opt-out. Original provider only if verified. Local otherwise. Verify exact cited evidence before caching or displaying selections. No history backfill. | A6 and integration verification, including that setting’s own A5 and A7 regressions. |

Each phase owns its own UI spec, runtime proof, security checks, rollback and guide edits. The last phase checks composition without postponing another phase’s acceptance. All tasks include UI and use Claude Opus 5.5 or higher.

## Contracts shared across merges

1. One `focused-inbox` preview. The feature is initially gated. Inside it the automatic option defaults on when Phase 5 introduces it. An explicit off survives restore and promotion. The interview correction supersedes opt-in wording. No changes to normal response length or speech budgets.
2. `ReplyManager` owns source state by request ID. `ReportManager` owns immutable Report versions and read methods. `src/server/voice/call-holds.ts` owns held lines. Only the daemon writes SQLite. Nullable additions live beside upgrades in `src/server/db.ts`. Allocate the next schema version at merge time in each modifying phase. Preserve old rows and append-only IDs. Keep registry events, snapshots and browser handlers exhaustive.
3. Phase 2 prevents Report binding from consuming an eligible Reply under the preview and exposes only an opaque conversation key and safe status to the UI. Phase 3 creates the shared visible member set after filtering and a server-validated read operation. Phase 4 excludes attached extras from standalone membership. Phase 5 derives from the remaining eligible sources. Counts, provider calls, commands and selection use that same visibility logic. No transcript extraction for grouping.
4. `report_upsert`, `voice_reply_upsert`, `voice_reply_remove`, mute and config changes remain authoritative. Announce mutations after commit. A source revision, membership version and daemon generation invalidate obsolete views. Live settings changes and disable paths fence callbacks. A missing field on an older client must never create permission to clear or transmit.
5. Use root **Delivery and read rules**, **Detail, model use and privacy** and **Engineering sequence and migration** as the compatibility contract. Preserve the narrower supersessions of D1, D5 and O1 recorded there. No prior plan is an additional implementation prerequisite. Each phase can be executed using these published guides and the current checkout.

## Findings resolved in this split

- Today the held queue has no originating request and short-line admission can reject long speech. Carry private proof only when exact. Preserve the written fallback on uncertainty.
- Speaker grouping is flattened in the split view and the figure called `unreadReports` includes Replies. Replace the unit counted without silently changing ask counts or creating another figure source.
- A sole recent request is only a candidate association. Keep the legacy substitution shortcut confined to preview-off behavior from Phase 2 onward. Phase 3 can group the preserved originals before Phase 4 pairs them. Standalone posting still requires the existing authorization, with no request prerequisite. Report read methods currently publish immediately, so a joint transaction needs owner-level deferred publication.
- Existing Reply records have no trusted model provenance. General background job resolution can inherit another provider. Require verified provenance for fresh inputs only, with a local fallback even when automatic summaries are on.
- The root numbers engineering concerns in explanatory order. Here the schema changes land with their first consumer. The automatic switch and its activation boundary land with the scheduler. No phase assumes a later schema exists.

## Verification and handoff

For every merge run the phase’s focused tests with the test-state preload and the native addon prepared first. Use TypeScript, lint, Konsistent, documentation, build, smoke and targeted browser gates in the guide. Use only fixture providers and listeners. Check widths, keyboard, two windows, live preview rollback and reset. CI owns complete suites. Keep PR evidence outside Git. The final composed run uses the root verification matrix plus the new specs named in the guides. Publication of these Markdown files is the only product of planning.
