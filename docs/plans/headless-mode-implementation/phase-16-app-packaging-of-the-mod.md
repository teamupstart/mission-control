# Phase 16: App packaging of the mod (WP15)

> **Settings sub-menu (plan revision 21, see `plan.md` 0.8).** The Settings > Feature flags > Headless mode sub-menu now draws the app half of setup: it calls the readiness read and the shim, step and run actions this phase's work added, and shows the PATH line. No packaging change.

> **PARTLY DONE (plan revision 20, see `plan.md` 0.7).** The app stages the bundled mod at start behind the `headless-mode` flag (`src/main/headless-mod-stage.ts`, tested in `test/headless-app-setup.test.ts`), including the test that an app-staged newer build makes doctor report `mod-current` stale and a full setup bring it current. No `electron-builder.yml` entry was needed, because `dist/**/*` already ships `dist/mod` outside `asar`; the diff touches no release config. Still open: the packaged-app dry run (`npm run package`, where the machine supports it) and the live walkthrough, which P18 owns. Below is the earlier text.

Source: `plan.md`, `phased-plan.md`. Common rules: `phased-plan.md` section 3. Spec v18, 7.10a.

**1. Outcome.** The built mod ships inside the desktop app outside `asar`, and the app stages it at start through the same `mod-stage.ts` that `mctl setup` uses.

**2. Entry and dependencies.** Direct prerequisite: P14 (`src/server/mod-stage.ts`).

**3. Scope.** One entry in `electron-builder.yml` if one is needed (none was: `dist/**/*` covers `dist/mod`) and one stage call at app start in `src/main/index.ts`. Non-goals: any other release, signing or CI change; the mod is not published to claude-code-extensions (D44).

**4. Findings.** `electron-builder.yml` is a controlled path: change only what this task requires. `asar` must stay off and `skills/` must stay out of `dist` (CLAUDE.md boundaries). Staging publishes by rename, never by copying onto the published path.

**5. Steps.** Add the mod folder to the app's unpacked resources. Call the stage function once at app start, flag-gated. Confirm the staged folder matches `npm run build:mod` output. Run the packaging dry run locally if it is available.

**6. Data and API.** None.

**7. Tests.** A test that the stage call runs once and is a no-op with the flag off; a test that an app-staged build with a newer version makes doctor's `mod-current` report stale and `mctl setup` bring it current, using P2's fake `claude` runner as P14 extended it; the existing packaging and smoke checks; `npm run package` where the machine supports it, with its result attached to the pull request.

**8. Merge and exit.** The packaged app contains the mod outside `asar`, and a newer staged build is picked up by `mctl setup`; the diff touches `electron-builder.yml` by one entry only.

**9. Handoff.** P18's live walkthrough exercises the packaged app.

**10. Cross-phase audit.** Uses P14's stage function unchanged; no other phase edits `electron-builder.yml`.
