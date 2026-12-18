# Phase 4: human-approved writes

Part of [phased-plan.md](phased-plan.md) for [plan.md](plan.md). It consumes C1 to C9. It
replaces the Phase 3 refusals named in C10 with cards.

## 1. Outcome

A session can ask for any of the four carded writes:

- publish or republish a workflow, and optionally move its own binding to the new version;
- change a built-in's repair round limits;
- edit a Persona that is in use;
- edit or reset Grill.

Each request returns a pending receipt at once and raises a card the daemon writes. The daemon
applies exactly what the card showed, and only on a human's answer. The outcome reaches the
session as a message. While the flag is on, Version history shows who published each version.

## 2. Entry criteria and dependencies

Phase 3 has merged, which provides the write dispatch, `logLibraryWrite`,
`WORKFLOW_LIBRARY_ACTIONS` and the C10 refusals.

## 3. Scope and non-goals

**In scope:**
- the registry entries `request_publish`, `request_round_limit`, `reset_session_action` and
  `get_proposal`;
- carded routing for the in-use Persona operations and for `update_session_action` on Grill;
- the proposal store;
- the resolve hook;
- `published_by_json`;
- the Version history attribution line;
- the Inbox listing for a card whose requester has gone;
- documentation.

**Not in scope:**
- moving other sessions' bindings;
- a change-log view;
- presence or locking in the builder.

## 4. Repository findings and inherited contracts

- **The resolve hook.** In `createReviewResolver` (`src/server/resolve-review.ts` 21-100):
  - resident proposals plug in through `resolution(id, action, by, selections)`;
  - that returns `{refusal}` or `{persist, publish}`;
  - `persist` runs inside `reviews.resolve`'s transaction, and `publish()` runs after it.
- **The answer's text.** The continuation text, addenda included, is built inside
  `reviews.resolve` (`reviews.ts` 1296-1300), before `publish()`. Any outcome the message
  reports must therefore be decided in `persist`.
- **Message-mode reviews.** `reviews.create(..., {waitMode: "message"})` returns at once and
  delivers the answer as a message. Today that mode is accepted only for snoozable `input` asks
  and plan forms (`reviews.ts` 486). `withdrawQuestion` (611) admits only the asking session's
  own open asks (`isAgentAsk`, `src/shared/async-input.ts` 105).
- **Orphaning.** On `session_remove`, and in the startup sweep, `ReviewManager` settles a
  session's outstanding reviews as orphaned (`reviews.ts` 228-230 and 1215-1222). No resolve
  hook runs.
- **Actors.** `ReviewActor` (`src/shared/types.ts` 3359) is one of `human`, `foreman`,
  `standing-approval`, `session:*`, `home:*`, `home-approval:*` or `mctl`. The resident hook
  refuses an answer from every actor except `human` with 403, and accepts a dismissal from any
  actor (`instruction-changes.ts` 299).
- **The Inbox.** It groups pending questions by session and skips those whose session is
  missing or settling (`src/shared/inbox/fold.ts` 757-760). An exempt card whose requester has
  gone would therefore stay pending without being shown.
- **Publishing.** `publishWorkflow(id, expectedDraftRevision, versionId, publishedAt,
  requestId?)` (`store.ts` 5276):
  - without a `requestId`, any version already cut from this draft revision is returned as
    idempotent;
  - with a `requestId`, a receipt for that id is returned. Otherwise it fingerprints the
    snapshot graph, reuses a version only when both its source draft revision and its snapshot
    fingerprint match, and inserts version MAX+1 when none does;
  - `WorkflowManager.publish` then calls `registry.upsertWorkflow`.
- **Rebinding.** `WorkflowManager.createBinding` (`manager.ts` 1861-1960):
  - it checks `replaceBindingId`;
  - it calls `store.replaceBindingAndCancel`;
  - it then stops the running check attempts and publishes run and binding events.
- **Other writes.** `setBuiltinRoundLimit` has no revision. Since Phase 2, the Persona and
  Session Action managers publish a committed write through `announce`, which also refreshes
  workflow summaries (C6).
- **Backups.** `SettingsBackupWorkflowVersionSchema` is in
  `src/server/settings-backups/catalogs.ts` (124). Restore writes versions in
  `store.restoreSettingsCatalogsInTransaction` (4430).

## 5. Implementation steps

1. **Schema.**
   - In `src/server/db.ts`, create `workflow_authoring_proposals` with the columns in the source
     plan. Put its partial unique index on `(kind, target_id) WHERE settled_at IS NULL`
     straight after the `CREATE TABLE`.
   - Add `addColumn(d, "workflow_versions", "published_by_json", "TEXT")` in `migrate()`.
2. **Attribution in the store.**
   - `publishWorkflow` takes an optional `publishedBy` and stores it.
   - Reads expose `WorkflowVersion.publishedBy?: {source: "library"} | {source: "session",
     sessionId, sessionName, reviewId, approvedBy: "human"}`.
   - The Library publish route passes `{source: "library"}`.
   - The backup schema and restore carry it as an optional field.
3. **Publish preview.** Add `WorkflowStore.publishPreview(id, expectedDraftRevision)`. It returns
   `{version, fingerprint, graph, alreadyPublished}` and writes nothing. It runs the same
   validation and snapshot build as `publishWorkflow`.
   - `alreadyPublished` follows the `requestId` path that the card's apply takes, never the path
     without one. It is true only when a version of this workflow already has this source draft
     revision and this exact snapshot fingerprint.
   - An unchanged draft whose frozen Persona or Action has changed since its last version has a
     new fingerprint. It is therefore not already published, and `request_publish` raises a card
     for version N+1. This is how the operator's "Refreshing snapshots" decision works.
4. **Change summary.** Add `src/shared/workflow-change-summary.ts` with
   `summarizeWorkflowChange(previous, candidate, catalogs)`, a pure function with bounded output.
5. **Proposal store.** Create `src/server/workflows/authoring-proposals.ts` with an
   `AuthoringProposals` class. Every C7 log from this class, and from the withdrawal path in
   `reviews.ts`, goes through `logLibraryWrite` (`library-audit.ts`) under the proposal's stored
   requester session id, with the actor C7 names. None needs an MCP caller.
   - **`request(caller, kind, target, payload)`** runs in one transaction:
     1. Settle any open proposal for the target as `superseded`. Close its review through a new
        `ReviewManager.closeSuperseded(id)`. It settles the review the way orphaning does, with
        `superseded` as the reason. It never writes `withdrawn`, which only the agent-withdrawal
        path writes (`src/shared/async-input.ts` 110-117). That path cannot do this anyway,
        because it admits only the asking session's own ask, and the earlier card may belong to
        another session.
     2. Raise an `input` review attributed to the caller. Its title, question and one decision
        (`apply` or `decline`) are rendered only from the stored proposal, its payload and the
        impact recorded when the request was made. Session-written text appears
        only inside a bounded, quoted diff. Create it in message mode. Extend the check at
        `reviews.ts` 486, and the withdrawal admission (`isAgentAsk`), to admit authoring cards
        without making them snoozable.
     3. Insert the row, keyed by the new review's id.
     4. Log `pending_approval` through C7.
     5. Return `{status: "pending_approval", reviewId, ...}`.
   - **Withdrawal:** when the requester withdraws its card with `withdraw_question`, the same
     transaction settles the proposal `withdrawn` and logs it through C7.
   - **Orphaning (index decision 6):** `orphanReviewsFor` and the startup sweep skip open
     authoring cards, so a card outlives its requester. Its answer's continuation follows the
     existing owed-continuation path.
   - **`resolution(id, action, by, selections)`:**
     - if the review is not a proposal, or its proposal is already settled, return null;
     - refuse an answer from any actor other than `human` with 403, and log `refused_actor`.
       A dismissal is accepted from any actor that may dismiss a review today, because it
       writes nothing;
     - otherwise return `{persist, publish}`.
   - **`persist`:**
     - re-check the target and write through the store-level method, as step 6 says;
     - on a mismatch, or on any store refusal, settle `stale` with the reason and write
       nothing;
     - a decline or a dismissal settles `declined` and writes nothing;
     - every path writes `outcome_json` and `settled_at`.
   - **`publish()`:** run the manager's post-write effects for the target, then log the C7
     outcome.
   - **`continuationNote(id)`:** the outcome sentence, including whether a rebind was skipped
     and why.
   - **`get(id, caller)`:** used by `get_proposal`. It returns only the caller's own
     proposals.
6. **What each kind re-checks and writes.**

   | Kind | Re-checked in `persist` | Written in `persist` | Done in `publish()` |
   |---|---|---|---|
   | `publish` | The draft revision, `publishPreview`'s fingerprint, and that the next version is still N | `publishWorkflow` with `requestId` set to the review id, plus attribution. Then the rebind's store write, when it still applies (step 7). | `registry.upsertWorkflow`, and the rebind's effects |
   | `round_limit` | The current values equal the values the card showed, and `judgeRepairRule` (C6) still allows them | `store.setBuiltinRoundLimit` | `registry.upsertWorkflow` |
   | `persona_edit` | The Persona's revision, or its access revision. For repository access, also `repositoryAccessRule` (C6). | The store write behind the requested `PersonaManager` method | `PersonaManager.announce` (C6), which also refreshes workflow summaries |
   | `grill_edit` | The Grill revision | The store write behind `SessionActionManager.update` or `reset` | `SessionActionManager.announce` (C6), which also refreshes workflow summaries |

7. **Rebind (index decision 4).** Split `createBinding`'s replacement path in two:
   - `prepareReplacement` works out the insert and the running attempt ids, and calls
     `store.replaceBindingAndCancel`. It runs in `persist`.
   - `finishReplacement` stops those check attempts and publishes the run and binding events.
     It runs in `publish()`.

   `createBinding` composes the two, so its behavior does not change. The rebind applies only
   when all of these hold:
   - the requester is still registered with the same binding note key;
   - its active binding is still the one the card named (`payload_json.bindingId`, recorded
     when the request was made);
   - that binding is on an older version of this workflow.

   Otherwise, or when `replaceBindingAndCancel` reports a conflict, the outcome reads "rebind
   skipped" with the reason.
8. **Wiring.**
   - Pass `AuthoringProposals` to `createReviewResolver` (`routes.ts` 6938).
   - Register `reviews.addContinuationAddendum((r) => proposals.continuationNote(r.id))`.
9. **Library route.**
   - Append `request_publish`, `request_round_limit`, `reset_session_action` and `get_proposal`
     to the registry.
   - Route the in-use Persona operations and Grill's `update_session_action` to
     `proposals.request` in place of the Phase 3 refusals (C10).
   - `request_publish` refuses a draft with errors (`validation`), and returns
     `already_published` when the preview says so. With `rebindMyBinding`, it records the
     caller's active binding id in the payload. With no active binding, it refuses
     `invalid_input`.
   - Before raising a card, `request_round_limit` calls `judgeRepairRule`, and a carded
     `set_persona_repository_access` calls `repositoryAccessRule` (C6). Either refuses
     `flag_disabled`. These are the same checks the manager methods and `persist` call, so no
     rule is written twice.
   - `update_persona`, `archive_persona`, `set_persona_repository_access` and
     `update_session_action` change their gate to `direct_or_carded` (C1).
   - `get_version` adds `publishedBy`, and a change summary from `summarizeWorkflowChange`
     against the previous version. `get_workflow`'s version metadata adds `publishedBy`.
10. **Telemetry and Copilot.**
    - Add the carded operations to `WORKFLOW_LIBRARY_ACTIONS`, with `session_action.reset` for
      the Grill reset (C9).
    - Add their tags to `COPILOT_MISSION_MCP_TOOLS` and `COPILOT_WAKE_REFUSED_TOOLS`.
    - `get_proposal` is a read, so it joins only `COPILOT_MISSION_MCP_TOOLS`.
11. **UI.** While the flag is on (C8), each `WorkflowVersionHistory.tsx` row and version detail
    shows "Published from the Library", or "Requested by <session name> · approved by you". A
    version with no attribution shows nothing.
12. **Inbox.** Add an Inbox item kind for an open authoring card whose requester is settling
    or gone. Today's session item needs a live session (`fold.ts` 105-107), so every switch over
    item kinds handles the new one:
    - fold it in `src/shared/inbox/fold.ts`, including `attentionDismissalKeys` (498);
    - count it in `src/shared/inbox/figures.ts`;
    - render it answerable in place in `src/web/components/AttentionInbox.tsx`.

    A card whose requester is live keeps the ordinary session grouping. This listing does not
    depend on the flag, because a card raised while the flag was on still needs an answer after
    it is turned off.
13. **Docs.**
    - `docs/security.md`: an authoring authority section beside "Resident instruction changes",
      covering the human-only answers and the loopback trust boundary.
    - `docs/workflows.md`: the cards, settlement and outcomes.
    - `docs/library-and-line.md`: attribution.
    - Run `npm run copilot-knowledge`.

## 6. Data, API and compatibility

- **New table:** created with `IF NOT EXISTS`, so an existing database opens unchanged.
- **New column:** nullable, so older versions read as having no attribution.
- **Backups:** exports with and without the field both restore.
- **`/api`:** request shapes do not change. Version responses gain an optional `publishedBy`.
- **Other writes:** these all go to existing tables:
  - `workflow_versions` and `workflow_publish_requests`;
  - the binding and run rows that `replaceBindingAndCancel` writes;
  - Persona and Session Action rows, and the built-in round-limit row;
  - `session_events` and telemetry.
- **Idempotency:** a single answer settles exactly once. A repeated answer finds `settled_at`
  already set, and does nothing.

## 7. Tests and verification

**Unit tests:**
- `test/workflow-change-summary.test.ts`: stage add, remove and reorder; policies; snapshot
  refresh.
- `test/workflow-authoring-proposals.test.ts`:
  - only `human` applies;
  - answers from `foreman`, `standing-approval`, `session:*`, `home:*`, `home-approval:*` and
    `mctl` are refused;
  - a card outlives its requester's eviction and a daemon restart;
  - a card cannot bypass a C6 flag rule, either when it is raised or when it is applied;
- every outcome is logged through C7 under the requester's session id, including after the
  requester has gone;
  - a stale revision, fingerprint, version number and round-limit value each settle `stale`;
  - superseding, withdrawal, decline and dismissal;
  - a requester that has gone still gets the write, with the rebind skipped;
  - an answer applies exactly once.
- extend `test/attention-inbox.test.ts`: a card whose requester is settling or gone folds into
  its own item, and a live requester's card stays in its session group.

**Integration tests.** Add `test/mcp-workflow-library-cards.test.ts`. It covers:
- the full loop:
  1. duplicate a built-in;
  2. publish version 1 through the Library, and bind the caller to it;
  3. edit with stages, then `validate`;
  4. `request_publish` with `rebindMyBinding`, then a human answer;
  5. version 2 exists with attribution, the run is cancelled and the binding is rebound;
- `get_version` attribution and its change summary;
- the round-limit card;
- the C6 refusal for judge repair through both surfaces: `/api` keeps today's 404 body, and MCP
  returns `flag_disabled`;
- republishing to refresh snapshots:
  1. publish version N, then edit a Persona that version N froze;
  2. `request_publish` on the unchanged draft returns `pending_approval` for version N+1, not
     `already_published`;
  3. a human answer creates version N+1 with the new snapshot;
  4. with nothing changed since, `request_publish` returns `already_published`;
- the Persona-in-use card;
- the Grill update and reset cards;
- `get_proposal` ownership;
- an attribution round trip through a settings backup.

**E2E specs:**
5. `e2e/specs/workflow-mcp-publish-card.spec.ts`:
   - a fixture session calls `request_publish`;
   - the card shows the daemon's text in the Inbox;
   - answering `apply` (labelled "Publish vN") creates the version;
   - Version history shows "Requested by" for that version;
   - a second card is raised, the requesting session is removed, the card still lists in the
     Inbox, and answering `apply` creates the version.
6. `e2e/specs/workflow-mcp-persona-card.spec.ts`:
   - an edit to a Persona that a task names raises the card;
   - approving it updates the Persona detail screen.

**Commands:**
- `npm run typecheck`, `npm run lint` and `npm run konsistent`;
- `npm run build` and `npm run smoke`;
- the files above;
- the two specs.

## 8. Merge and exit criteria

- All four card kinds apply only on a human's answer, and only to the state the card showed.
- Outcomes arrive as messages.
- Attribution is stored and shown while the flag is on.
- A card stays listed and answerable after its requester ends.
- The source plan's test strategy holds in full.

## 9. Downstream handoff

This is the last phase.

**Graduating the flag later:** follow `docs/feature-flags.md`. Nothing here depends on the flag
except its gates.

**Later work must not:**
- let a non-human actor answer or apply a proposal;
- move a card's write out of the review transaction.

## 10. Cross-phase audit record

- **Rebind timing:** the rebind is split between the transaction and post-commit, because the
  answer's text is built before `publish()` (index decision 4).
- **Waiting:** the card is created in message mode, so the call returns at once, and the
  requester can withdraw it with `withdraw_question`.
- **Requester gone:** a card is exempt from orphaning, which keeps the operator's decision that
  an approved write still applies (index decision 6). The Inbox lists such a card as its own
  item, because the session-grouped list drops it.
- **Round limits:** a built-in round-limit card is checked against the values it showed,
  because there is no revision (index decision 5).
- **E2E ownership:** this phase owns specs 5 and 6 in the index.
- **Snapshot refresh (revision 4, Inspector finding on the plan's pull request):**
  `alreadyPublished` follows the `requestId` rule, a version with this draft revision and this
  exact fingerprint. The legacy rule of one version per draft revision would have answered
  `already_published` to every snapshot refresh. The integration tests now republish an
  unchanged draft after a frozen Persona changed.
- **Audit (revision 4, same review):** C7 takes the requester's session id and an actor, so every
  outcome here is logged from the review path without an MCP caller.
- **Rules and effects (revision 4, same review):** the card request and `persist` call the same
  C6 checks as the manager methods, and `publish()` calls the managers' `announce`, which
  refreshes summaries. No rule or refresh is restated in this phase.
