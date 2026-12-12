# Phase 2: Pi and Gemini delivery

## Outcome

With the flag on, Pi sessions (terminal and SDK) and Gemini sessions (terminal and ACP) that Mission Control launches receive the enabled skills from their session bundle. A toggle reaches running Pi sessions through `/reload` and Gemini terminal sessions through `/skills reload`. A Gemini ACP session picks the change up at its next launch, as today.

## Entry criteria

Phase 1 has merged: the slot, the bundle API, the predicates and the duplicate rule exist.

## Scope

Pi and Gemini launch, resume and resident paths; their `sessionSkills` declarations; their reload behaviour.

**Non-goals:** Codex (Phase 3). The global switch and link removal (Phase 4). Any change to Gemini's MCP selection or standing-instruction handling.

## Repository findings and inherited contracts

- **Pi 0.85.1:**
  - The terminal takes a repeatable `--skill <path>`, and a directory loads every skill inside it (help output and `dist/core/skills.js:372-396`, verified).
  - The SDK takes `resourceLoaderOptions.additionalSkillPaths` (`resource-loader.d.ts:82`, verified against 1.6.0). Re-check this against the pinned 1.8.0.
  - Pi also reads `~/.agents/skills`.
  - Launch sites: `preparePiLaunch` (`src/server/harness/pi/launch.ts:22`), `dispatcher.ts:1202` and `:1213`, `resume.ts`, and `src/server/harness/pi/sdk-deps.ts:465`.
- **Gemini 0.72.1:**
  - `GEMINI_CLI_HOME` redirects both user skill roots, `<home>/.gemini/skills` and `<home>/.agents/skills` (bundled code, verified).
  - Today the overlay is built only for some launches (`src/server/harness/gemini/launch.ts:45`, `src/server/harness/gemini/sdk.ts:1300-1313`), and it links both roots back to the operator's folders (`home-overlay.ts:175-176`).
- Inherits from Phase 1: the slot, `materializeSessionBundle`, the predicates, the duplicate rule, and the bundle removal on `session_remove`.

## Implementation steps

1. Declare `sessionSkills` for Pi:
   - terminal: `launch-args` rendering `--skill <bundle>/pi`;
   - SDK: `sdk-option` mapping to `additionalSkillPaths`;
   - global folders read: `~/.pi/agent/skills` and `~/.agents/skills`.
2. Pi terminal launch and resume: materialize the bundle and pass the argument when `sessionDelivery("pi")` holds. Pi SDK: add the path to `additionalSkillPaths`.
3. Pi reload: keep the `/reload` command on the terminal. On the SDK, use a loader reload if the pinned SDK exposes one; otherwise mark Pi SDK as next-launch only in the capability.
4. Declare `sessionSkills` for Gemini:
   - both runtimes: `home-overlay`;
   - global folders read: `~/.gemini/skills` and `~/.agents/skills`.
5. In `home-overlay.ts`, when skills are delivered, build the overlay even if no MCP descriptor or standing instructions exist. Make `<overlay>/.gemini/skills` a real folder: link each operator entry from `~/.gemini/skills`, then add the bundle copies. Keep the `.agents/skills` link back to the operator's folder. Every other overlay behaviour stays the same.
6. Gemini terminal reload keeps `/skills reload`. ACP is unchanged: no reload, next launch.

## Compatibility

Flag off: unchanged. Gemini still follows the `gemini-integration` preview gate for whether it is available at all. The operator's own Gemini skills stay visible in the overlay.

## Tests and verification

- Unit tests:
  - Pi argument rendering and the SDK option;
  - overlay construction: operator skills still listed, bundle skills added, the real `~/.gemini/skills` untouched, overlay removed with the bundle.
- `fake-pi.mjs`, `fake-pi-sdk.mjs` and `fake-gemini.mjs` record what they received. E2E specs launch each with the flag on and assert delivery.
- Locally, with nothing sent to a model: `gemini skills list` under a throwaway overlay shows both the operator's skills and the bundle's skills.
- Run `typecheck`, `lint`, `konsistent`, `build`, `smoke`, the new specs, and the existing `skills-*` tests.

## Merge and exit criteria

The tests above pass. Flag-off behaviour is unchanged. The PR records the Pi SDK reload decision and the `gemini skills list` probe.

## Downstream handoff

Phase 4 may rely on Pi and Gemini declaring `sessionSkills`, so their global folders become eligible for cleanup. Do not change the Phase 1 contracts.

## Cross-phase audit

- Uses only the Phase 1 APIs.
- Does not touch Codex files, so it can merge before or after Phase 3.
