# Phase 2 · Reliable transcript completion

Keep a settled Droid reply recoverable across failed transcript writes, with one durable record and one honest turn outcome.

## Entry and scope

Mission Control only. Start after the planning PR merges. There are no prior implementation dependencies. Read the [root plan](plan.md) and [phase index](phased-plan.md). Address [lost replies](https://github.com/teamupstart/mission-control/issues/2447) and the persistence portion of [live evidence](https://github.com/teamupstart/mission-control/issues/2395). Do not change permission, discovery or release behavior.

## Existing contracts

`openFactoryTranscript` in `src/server/factory-droid/transcript.ts` uses an append-only private descriptor. `finish()` clears pending evidence in `finally` even on failure. `close()` marks the writer closed before retry. The managed driver calls finish before emitting completion. Preserve legacy JSONL and the existing lifecycle API.

## Implementation order

1. Write fault-injection tests before the fix. Cover a throw before bytes, a short UTF-8 write followed by a throw, a completed write followed by an error, and a permanently broken descriptor.
2. Freeze the sanitized final record and its starting byte offset. Under the sole writer compare the actual suffix to the expected bytes. Count an exact record once. Complete only a proven prefix, without truncating unrelated bytes. Reject any mismatched or changed identity and keep failure visible. Preserve the prior crash-tail delimiter behavior.
3. Keep pending evidence through a recoverable failure. Give finish or orderly close one bounded recovery path, prevent a new turn overtaking it, and always release the live entry and descriptor on final retirement. Never resubmit to Droid.
4. Adjust only the completion and teardown portions of `src/server/factory-droid/sdk.ts`. Emit `turn_done` and usage once after success, or an explicit failure on exhaustion. Preserve partial and unconfirmed evidence on lost connections. Update transcript behavior documentation.

## Verification

Run `node --test --import ./test/setup-state.mjs --import tsx test/factory-transcript.test.ts test/factory-sdk-driver.test.ts`. Assert exact bytes and parsed rows after both finish and close retries. Test stale tool IDs, pre-ack output, interrupted streams, live reopen and legacy text. Check for leaked descriptors and duplicate usage. Cover any changed visible failure in the Factory Playwright spec.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

Merge after the original loss fails before and passes after repair. Preserve the existing transcript API for Phase 4 and the verified single result for Phase 6.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Unit B touches settlement and cleanup. Phase 4 owns launch grants in the same driver. Keep those changes independent and reconcile overlapping hunks on main. Phase 1 is unrelated.
