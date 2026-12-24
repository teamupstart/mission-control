# Phase 3 · Mac compatibility and key exposure

Identify which local Droid builds can be qualified on this Mac and measure what local code can read without exposing any real credential.

## Entry and scope

Mission Control only. Start after the planning PR merges. There are no prior implementation dependencies. Read the [root plan](plan.md) and [phase index](phased-plan.md). Own the compatibility and synthetic exposure portion of [issue #2393](https://github.com/teamupstart/mission-control/issues/2393). Keep the production release decision closed. No authenticated prompts, operator key, isolation service, VM, release configuration or signing changes.

## Existing contracts

`src/server/factory-sdk.ts` sends protocol 1.406.0 with bounded frames, folder trust, a private home and the auto-update guard. `src/server/harness/factory-release.ts` currently refuses every launch. Linux marker results do not qualify macOS. The existing Python reproduction relies on Linux isolation and cannot supply a Mac pass.

## Implementation order

1. Inspect the installed executable without loading user configuration or credentials. Pin the Mac architecture, resolved binary identity, version and digest. Factor a side-effect-free compatibility check separate from the release decision. Use supported fields and observed peer behavior. Own identity checks before spawn, during the entire child lifetime and at teardown. Monitor the resolved target and path replacement with bounded periodic identity checks, including while idle or waiting for approval. Revalidate on change and before sends or grants. On replacement, digest drift or verification loss, invalidate the transport, block further sends and approvals, retire pending requests, report a redacted failure and reap the child tree without replay or false completion. Stop monitoring on teardown. Reject incompatible protocol.
2. Build a bounded macOS counterpart to `scripts/repro-factory-credential-exposure.py` using a disposable account boundary or a controlled fixture with no access to real secrets. Use synthetic local endpoints, private paths, explicit environment and restricted network. Never inspect real process secrets or point a marker probe at the operator file. If a surface cannot be safely measured, mark it untested.
3. Exercise an approved harmless shell, inherited home and project hooks, plugins and MCP. Record positive controls for actual execution and boolean marker reachability via environment or fixture file. Try supported sandbox settings and minimal mitigations. Keep folder trust, empty Mission MCP key overlay and private homes. Block unintended extension startup, unstable identity and secret-bearing product output. Residual same-user access alone is accepted for warned interactive use.
4. Test malformed frames, long history near the limit, update guard, timeout, cancellation and descendant cleanup. Keep compatibility diagnosis separate from authentication. Record sanitized host results and unverified rows in a focused companion to the harness guide. No global configuration changes or persisted switch.

## Synthetic output checks

Supply Phase 6 with a repeatable collector and a checklist for process and child argv, daemon and Electron logs, stdout and stderr, events including SSE, live and saved transcripts, settings exports, diagnostics and evidence. For each isolated run generate a unique disposable marker in the fixture key file, never in the command line. Use only synthetic state, the pinned real binary and a loopback model. Drive startup, a successful tool turn, a controlled failure, restart and export. Collect only owned processes and fixture outputs. Check the actual child arguments at spawn and inspect each stream or artifact before cleanup, including the proposed proof bundle. Never collect the configured key.

Prove each detector finds a seeded leak in a separate synthetic control and that the corresponding clean path was actually observed. Include chunk boundaries in stream controls. Fail on a marker match, missing capture or ineffective control. Report only per-surface verdicts and counts, runtime and candidate identity. Destroy raw captures. Record local tool access separately from product-output leakage. Only the former has an accepted exception.

## Offline failure signals

Phase 3 owns the mapping in `src/server/factory-droid/startup.ts` and `src/server/factory-droid/diagnostics.ts`. Exercise these cases with synthetic fixtures in `test/factory-droid-startup.test.ts`, `test/factory-sdk-connection.test.ts` and `test/factory-sdk-driver.test.ts`. Run all three with the preload below. Assert the distinct safe result and recovery guidance at the applicable startup, RPC or turn boundary.

| Fixture signal | Expected guidance |
| --- | --- |
| Missing CLI or missing or unreadable private key file | Distinguish install or locate Droid on the daemon host from provisioning or fixing the private file and rechecking. |
| Incompatible protocol or rejected method (`-32600`, `-32601`) | Check CLI compatibility before retrying. |
| Rejected credentials (`-32001` or `model_authentication_failed`) | Check Factory or model provider credentials without displaying them. |
| `model_rate_limited` | Wait before retrying. |
| `model_usage_exhausted` | Check the account or workstream budget. |
| Ordinary failure, unknown code or unrecognized reason | Return a fixed generic failure for that operation without guessing the cause. |

Use stable structured signals only where available. Include misleading vendor prose and synthetic secrets in error data and stderr. Assert that neither reaches the result and that unknown signals stay generic. Hand Phase 6 these cases and fixed messages for dashboard verification. Never provoke a real authentication, quota or rate failure.

## Verification

Run `python3 test/factory-credential-receipts.test.py` and `node --test --import ./test/setup-state.mjs --import tsx test/factory-sdk-connection.test.ts test/factory-droid-startup.test.ts test/factory-sdk-driver.test.ts test/factory-dispatch-gate.test.ts`. Run the new local marker command with fixture-only inputs and document the exact command, versions and results. Hold a fake CLI turn open with an approval pending. Atomically replace only its disposable executable and require detection within the documented monitor interval before any further input. Record sanitized identity change, failed outcome, rejected late approval and reaping. Repeat with an unchanged control and verify watcher cleanup. Hand Phase 6 this fixture and failure signal. Check packaged smoke using `node scripts/smoke-factory-sdk.mjs` with the staged app path as its argument. This fake-CLI package smoke cannot qualify output safety. Test the collector with positive and clean controls for every surface. Phase 6 owns running the full matrix on both assembled Mac paths.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

The compatibility helper must fail closed on unknown inputs. Report observed, blocked and untested outcomes independently. Phase 5 may reuse version checks. Phase 6 owns the final production eligibility and real-account measurements.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Unit C stays independent of Setup, transcript and tool grants. Do not edit the Phase 4 permission vocabulary. The operator replaced the absolute local-read restriction only for the warned interactive path. The background proof is stricter.
