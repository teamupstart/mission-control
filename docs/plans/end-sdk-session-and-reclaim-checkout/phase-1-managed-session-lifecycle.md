# Phase 1: Managed completion and resume

## Outcome and entry

After the plan merges, deliver the preview end action, crash recovery and truthful task settlement across managed SDK and terminal sessions. This is the first implementation phase, solely in mission-control. Owned checkouts remain visibly held for guarded recovery. No destructive return or recovery payload is introduced here.

## Implementation

1. At src/server/db.ts and the shared session contracts, add backward-compatible episode enrollment, durable provenance, zero-or-more owned generations, access grants, disposition, launch claims and end obligations. Provide a provider/configuration admission gate that defaults closed for production checkout-owning episodes until Phase 3 supplies its verified capability. On refusal leave the whole episode under legacy retention, including mixed unsupported attachments. Never reserve a lease merely to discover its provider cannot return it. Enroll prospectively under the same repository/generation arbitration checked by queued legacy jobs. Restore before startup reconciliation. Gate only new enrollment; previously enrolled live and history actions survive preview disablement.

2. In src/server/tasks.ts, Registry’s session_remove consumer and startup twin, perform delivery-only writes for automatic verified successes. Preserve scout/provider gates, merge quorum, plan receipts, timestamps and dependencies. Persist observed primary, secondary and historical PR bindings at observation time; use the existing by-URL poller after eviction. Accept explicit operator Complete on an already-done task. In one durable transition establish end disposition and closure obligations before stop. A crash keeps the same episode and reservation.

3. Trace src/server/routes.ts terminal launch, terminal/resume-launch.ts, resume-lease.ts, SDK control and rediscovery. Bind the receipt to the exact episode, arbitrate Resume/Complete and submission/cancellation with conditional durable transitions. Fence launcher helpers and backend queued starts before declaring quiescence; absence of a PID cannot clear uncertainty. Use the existing Registry eviction, including on retry. Access-only history resume validates the directory identity and grant; end only unlinks it.

4. Update session action selection, KillModal.tsx, CompleteModal.tsx, history and API responses. Show Complete for bound or verified-managed launches, Kill for external taskless terminals. Show End without shipping, blocked dependents and held reasons. Reject ambiguous identity. Route the new end action through the daemon, including standalone episodes. Surface safe retry, preserve existing runtime stop and turn interrupt APIs.

## Verification and exit

Use the repository preload: node --test --import ./test/setup-state.mjs --import tsx test/task-completion.test.ts test/task-completion-reconciler.test.ts test/task-hibernation-terminal-resume.test.ts. Add focused cases for both receipt race orders, reconciling while a submitter is paused, verified non-code success, merged done-task resume, access-only sentinel preservation, preview rollback and external-terminal Kill. Run npm run build and the new Playwright spec through npm run test:e2e with fake runtimes. Check typecheck, lint, konsistent and smoke per AGENTS.md. Exit when the operator can end or resume through history after restart and legacy sweeps cannot claim an enrolled generation.

## Handoff and audit

Phase 2 receives durable episode/outcome identity, a retryable end obligation, and a separately recorded verified shutdown result for the same episode incarnation and owned generation. Publish that result only after launch authorization is fenced, backend receipts are reconciled and runtime absence is confirmed. Pending or uncertain results survive restart as blockers for capture. Phase 3 receives exclusive managed return authority and confirmed runtime/launch quiescence. Keep the task status and PR evidence independent of release. Exercise post-eviction polling using simulated reassignment here; Phase 3 owns the real provider reassignment proof.
