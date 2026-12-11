# Phase 3: Codex delivery

## Outcome

With the flag on, Codex sessions Mission Control launches, both app-server (SDK) and terminal, receive the enabled skills from their session bundle without anything written to `~/.agents/skills`. Codex then declares `sessionSkills`, so Phase 4 can stop writing the shared folder that Pi and Gemini also read.

## Entry criteria

Phase 1 has merged.

## Scope

- Codex app-server skill roots.
- A per-session `CODEX_HOME` overlay for terminal launch and resume.
- Rollout-path mapping and session discovery through that overlay.
- Codex resident runs.

**Non-goals:** Pi and Gemini (Phase 2). The global switch and link removal (Phase 4). Any change to the resident MCP selection rules.

## Repository findings and inherited contracts

- **App-server:**
  - The `skills/extraRoots/set { extraRoots: [...] }` call adds a root for that one app-server. A local test verified that `skills/list` gained the skill and `skills/changed` fired, and that the existing roots stayed.
  - One app-server runs per session (`src/server/harness/codex/sdk-deps.ts:225`). Send the call after `initialize` (`src/server/harness/codex/sdk.ts:1643`) and before `thread/start` or `thread/resume` (`:1758-1761`).
  - `e2e/fixtures/fake-codex.mjs:1122` answers unknown methods with an empty result.
- **Terminal:**
  - No flag or config key adds a skill root. Codex 0.172.0 binary strings show this, and `skills.config` only enables or disables known skills.
  - The skill roots are `$CODEX_HOME/skills`, `~/.agents/skills`, repo `.agents/skills`, system skills and plugins.
  - `prepareResidentCodexHome` (`src/server/harness/codex/resident-home.ts:309`) already builds an overlay by linking every `~/.codex` entry and generating `config.toml`. `operatorRolloutPath` maps rollouts back.
  - `prepareCodexLaunch` (`src/server/harness/codex/launch.ts:72`) returns arguments only, with no environment channel.
- Inherits from Phase 1: the slot, the bundle API, the predicates and the duplicate rule. The duplicate rule for Codex counts `~/.agents/skills`.

## Implementation steps

1. **App-server:** after `initialize`, when the bundle has a `codex/` folder, send `skills/extraRoots/set` with that one path. Do this on new threads and on resume, before the thread call. Resident runs do the same, or add the bundle to their existing overlay, whichever keeps their MCP verification untouched.
2. **Terminal overlay:** generalize the resident overlay builder into a shared helper with two modes.
   - The resident mode keeps its generated `config.toml`.
   - The new session-skills mode links every operator `~/.codex` entry, including `config.toml` and `auth.json`, unchanged. It makes `skills/` a real folder holding links to each operator entry (including `.system`) plus the bundle copies.
3. Give `prepareCodexLaunch` an environment channel so terminal launch and resume set `CODEX_HOME` to the overlay. Thread it through `dispatcher.ts:1068` and `resume.ts`.
4. Map rollout paths and session discovery through the overlay, so transcripts, usage, compaction and resume find the session under the operator's home as today. Reuse `operatorRolloutPath`.
5. Delete the overlay with the bundle on `session_remove`, and include it in the startup sweep.
6. Declare `sessionSkills` for Codex once both runtimes work. Global folder read: `~/.agents/skills`. Reload: none, because Codex watches its roots.
7. **Probe (no prompt):** confirm the app-server watcher reports a change to a file under an extra root, and that a terminal session sees a skill added to the overlay's `skills/`. Record both in the PR.

## Compatibility

- **Flag off:** unchanged, with no overlay and no call.
- **Flag on:** the operator's `~/.codex` is never written. New rollouts land under the operator's home through the linked `sessions` entry, so existing discovery keeps working. Verify this explicitly.

## Tests and verification

- Unit tests:
  - the call precedes `thread/start` and `thread/resume`;
  - overlay entry linking, including `.system` and auth;
  - rollout mapping;
  - overlay removal and sweep.
- `fake-codex.mjs` records the call and the `CODEX_HOME` it was started with. E2E specs cover the flag-on launch and resume for both runtimes.
- Run `typecheck`, `lint`, `konsistent`, `build`, `smoke`, the new specs, and the existing Codex and `skills-*` tests.

## Merge and exit criteria

The tests pass. A terminal Codex session under the overlay resumes, shows its transcript and reports usage. Flag-off behaviour is unchanged.

## Downstream handoff

Phase 4 relies on Codex declaring `sessionSkills`, which makes `~/.agents/skills` eligible for cleanup. The overlay helper's resident mode must keep its current guarantees.

## Cross-phase audit

- Uses only the Phase 1 APIs.
- Does not touch Pi or Gemini files, so it can merge before or after Phase 2.
- The resident overlay change is limited to extracting a shared helper. The resident MCP verification (`codexResidentMcpVerdict`) is untouched.
