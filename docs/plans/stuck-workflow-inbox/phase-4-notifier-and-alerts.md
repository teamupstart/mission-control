# Phase 4: Notifier handoff and alert gating

## Outcome

Agents stop filing their own recovery questions because the Inbox card asks the operator
instead, and questions they already filed are withdrawn. Desktop alerts for workflow runs follow
one setting, off by default. The Away digest lists the workflow cards.

## Entry criteria

Phase 3 has merged. The card must exist before agents stop asking.

## Scope

- `WorkflowRecoveryNotifier` and `recoveryChoicesFor(...).ask`, under the flag.
- The `inbox.workflowRuns.alerts` setting (`off` by default, `hard`, `all`), with its owner,
  control and the shared delivery filter.
- The `workflow-attention` alert arm for owed and stall verdicts.
- Away digest lines for workflow cards.

**Non-goals:**

- Removing the ask path. It is deleted when the flag retires, in a later change.
- Headless.

## Repository findings

- `recoveryChoicesFor` builds `ask` and `recoveryNoteText` (`src/shared/workflow-recovery-moves.ts`).
- The notifier (`src/server/workflows/recovery-notifier.ts`) withdraws stale marked asks
  through `withdrawStale`. Call-mode asks cannot be withdrawn.
- `detectAlerts(prev, next)` (`src/shared/alerts.ts`) has no settings input. Delivery is
  filtered in `src/web/useNotifier.ts` and in the Away watcher (`src/server/away/watcher.ts`).
- The digest is built by `buildDigest` (`src/server/away/digest.ts`) from the alert buffer.

## Implementation steps

1. **Ask.** With the flag on, `recoveryChoicesFor(...).ask` is null.
   `recoveryNoteText` gains this sentence: "Your operator has been asked in the Mission Control
   Inbox. Do not file a recovery question; carry on or wait."
2. **Withdrawal (R3.6).** On the flag's off-to-on transition, and on each `consider` while the
   flag is on, the notifier withdraws every open message-mode ask carrying a recovery marker,
   with the reason "Replaced by the workflow card in the Inbox". Keep the 409
   `recovery_offer_stale` refusal for agents still on the old path.
3. **Setting.** Declare `inbox.workflowRuns.alerts` with its owner in
   `session-settings-owners.ts`, its schema and default `off` in `protocol.ts`, and a control in
   Settings > Inbox. Access is operator-only write and session read.
4. **Verdict alert.** Add a `workflow-attention` arm to `detectAlerts(prev, next)` in
   `src/shared/alerts.ts`. It fires when a run's `attention` becomes an owed or stall verdict,
   or that verdict's `stopKey` changes, comparing the two snapshots. It fires once per
   `stopKey`. Hard and failed verdicts are left to today's `workflow` alerts, so nothing is
   alerted twice. The parked-run Stuck alert is not a source, because Phase 3 suppresses
   `workflow-parked` for runs with a verdict. With the flag off, summaries carry no `attention`,
   so the arm never fires.
5. **Filter.** `workflowAlertDelivered(alert, setting, flagOn)` lives in `src/shared/alerts.ts`.
   It classifies the workflow alert kinds:
   - `hard`: `workflow` and `workflow-repeat` for a run turning blocked or failed, an uncertain
     delivery, Inspector enablement, and `workflow-attention` for an owed verdict (owed waits
     are treated as hard blocks, R2.9);
   - `stall`: `workflow-attention` for a stall verdict.

   `hard` delivers the hard class, and `all` (Hard blocks and stalls, R2.6) delivers both.
   It returns false when the setting excludes the class. Apply it at the desktop delivery
   points in `useNotifier.ts` and in the watcher's notification path. The digest buffer is not
   filtered (P3, R2.6).
6. **Digest.** While the Workflow runs category is on, `buildDigest` lists each open workflow
   card once (workflow, session, cause) from the run summaries' `attention`.
7. **Docs.** In `docs/workflows.md`, update "Recovery from a session". In
   `docs/attention-and-alerts.md`, add the alert setting and the digest. Also update
   `docs/session-settings-inventory.md`.

## Tests and verification

- **Unit, notifier:**
  - `ask` is null with the flag on;
  - the note text changes;
  - existing marked asks are withdrawn;
  - call-mode asks are left alone.
- **Unit, alerts:**
  - `detectAlerts` raises `workflow-attention` once per owed or stall `stopKey`, never for hard
    or failed verdicts, and never without `attention`;
  - `workflowAlertDelivered` against all three setting values, with owed under `hard` and
    stalls only under `all`;
  - the digest lines.
- **E2E** in `e2e/specs/inbox-workflow-alerts.spec.ts`: the alert setting control appears in
  Settings > Inbox and persists. Assert the visible control and its saved value.
- Commands: the focused unit files, `npm run build`, the new spec, typecheck, lint and
  konsistent.

## Exit criteria

- With the flag on, no agent recovery question is filed or left open.
- Desktop workflow alerts are silent by default and follow the setting. Under `all`, a stall
  verdict raises an alert.
- The digest names open workflow cards.
- With the flag off, everything is unchanged.

## Downstream handoff

This is the last phase of the dashboard path. The flag's later promotion and the deletion of the
ask path belong to the flag lifecycle, not to this plan.

## Cross-phase audit

- Depends on Phase 3's card and category.
- Uses Phase 1's verdict for the stall classification and the digest.
- Leaves Phase 2's builder unchanged.
- Phase 5's headless work does not touch the notifier or alerts.
- Revision 3: the stall class comes from the new `workflow-attention` arm, not from the
  parked-run Stuck alert that Phase 3 suppresses. Owed verdicts alert under `hard`.
