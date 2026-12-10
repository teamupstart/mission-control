# Phase 2: agy spike, recorded frames and fake fixture

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5, 8, 11), `phased-plan.md`. Decisions: D7, D16, D17, D18.

## Outcome
Real `agy acp` and `agy -p` behaviour is measured once and recorded, so every later phase builds against evidence instead of help text. No product behaviour changes.

## Entry criteria
- The planning PR is merged.
- The operator has signed in to agy (`agy acp --login`), and `agy usage --json` succeeds. If not, stop and ask the operator through the attention inbox. Do not attempt interactive OAuth.
- The operator allowed a handful of tiny prompts (D7). Use one-word prompts and spend nothing else.

## Scope
- `scripts/probe-antigravity.ts`, modelled on `scripts/probe-gemini-harness.ts --acp`. Drive `agy acp --disable-telemetry` against a scratch working directory (never a real repository) and record:
  - `initialize` and `session/new`, with a stdio MCP server (a tiny local echo server) and `additionalDirectories`;
  - one prompt whose answer streams; a prompt that triggers `session/request_permission` (create a file in scratch), answered once each way;
  - `session/set_mode` for default, accept-edits, plan and auto, and the `autoReview` metadata in auto;
  - `session/set_model`, and the model list as ACP or `agy models` reports it;
  - `session/cancel` mid-turn; `session/load` and `resume` after the process restarts; `fork`; `close`;
  - whether `PromptResponse` carries usage; where agy writes its transcript, and its line format (redacted sample);
  - `_meta.antigravity.systemPrompt.append` taking effect;
  - whether the operator's own agy MCP servers (`~/.gemini/config/mcp_config.json`) load into the session, and any flag or `--process-per-session` option that excludes them;
  - agy's user skills directory (D17), from its docs, `agy --help` or a probe that lists skills;
  - whether ACP `authenticate` is needed for `gemini-api-key` and `agent-platform`, from the `initialize` response and the docs only (no keys used);
  - the sign-in method signal: which field tells Mission Control the method a session runs on (Google login, Enterprise, API key or Vertex). Candidates are the `initialize` or `session/new` response, an `authenticate` result, `_meta.antigravity.tier` and `agy usage --json`. Record the field and its values for the Google login measured live, and from the docs for the other three;
  - the `agy -p "..." --output-format json` envelope and how a prompt is passed (argument or stdin).
- Write the redacted frames to `test/fixtures/antigravity/acp/probe-<version>.jsonl` (redact tokens, emails and home paths).
- `test/antigravity-acp-contract.test.ts` replays the fixture through `acp-protocol.ts` parsing and asserts the shapes later phases rely on.
- `e2e/fixtures/fake-agy.mjs`: a scripted ACP server and `-p` responder shaped from the fixture, with the scripts `AGY_ASK`, `SLOWLY` and `AGY_MCP` (renamed from `GEMINI_ASK`, `SLOWLY` and `GEMINI_MCP` in `fake-gemini.mjs`). Phase 2 owns this file and its `agy` entry in `e2e/fixtures/fake-agents.ts` (copied into the fake bin directory like `fake-gemini`). It does not depend on Phase 1: Phase 1's Setup spec uses its own stub, `e2e/fixtures/fake-agy-status.mjs`, which Phase 2 leaves alone.
- `docs/plans/gemini-antigravity-migration/spike-findings.md`: one table answering each item above, the minimum agy version (D16), and the parity-matrix rows it changes.

## Non-goals
No change to `src/`. No engine switch.

## Tests and verification
The probe runs green against real agy (operator-present run; paste the command output into the PR with secrets redacted). The contract test passes. `npm run lint` and `npm run typecheck` pass.

## Merge and exit criteria
The fixture, the fake, the contract test and the findings note are merged. Every "unknown until spike" row in the source plan's matrix has an answer in the findings note.

## Downstream handoff
Phases 3, 5 and 6 consume the fixture, the fake's script names and the findings note. Extend the fake; never rename its scripts. If agy changes shape later, re-record under a new `probe-<version>` file.

## Cross-phase audit
If the findings disprove a later phase's route, for example no transcript file or no MCP exclusion, record the change in the findings note. The affected phase adapts and notes the deviation in its PR.

Revision 5 (Inspector review): the sign-in method signal was added to the probe list, because Phase 5's priced-or-quota rule consumes it.

Revision 4 (Plan Validation repair round 1): Phase 2 no longer extends a Phase 1 fake. It creates the full fake and the `fake-agents.ts` entry itself, and Phase 1 keeps a separate stub, so the two phases share no file and merge in either order.
