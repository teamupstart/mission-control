# Phase 1: knowledge pack

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

Mission Control builds Copilot's knowledge from its own docs and registries, so the knowledge
cannot drift from the code:

- a **digest** of at most 45K tokens;
- an embedded **docs index**;
- two read-only lookup tools.

Tests fail when the digest is stale, a citation breaks or the cap is exceeded (R1.4). Nothing
user-visible ships; Phase 2 is the first consumer.

## 2. Entry criteria

None. This phase runs alongside Phase 0.

## 3. Scope and non-goals

**In scope:**
- the manifest;
- recipes;
- the generator;
- the generated digest;
- the docs index;
- the lookup tools and their routes;
- the `copilot` flag declaration (C4);
- tests;
- the **Task kinds** heading in `docs/dispatch-and-backlog.md`.

**Not in scope:** the persona and any session (Phase 2), the UI (Phase 3), memory (Phase 4).

## 4. Repository findings

- `scripts/builtin-markdown.ts` embeds exact Markdown bytes because `docs/` is not packaged.
  `electron-builder.yml` ships `dist/**/*`, so a file under `dist/copilot/` ships.
- Generated modules have no `--check` mode. Freshness is a unit test that re-renders the module
  and compares it with the committed copy (`test/residents-builtin.test.ts`,
  `test/builtin-personas.test.ts`).
- `scripts/check-doc-links.mjs` resolves GitHub-style anchors for every `docs/*.md`.
- The task-kind text (chat, plan, scout, Add to backlog) sits under "Attaching more than one
  repository" in `docs/dispatch-and-backlog.md`, which has no heading of its own.
- Registries the digest reads:
  - `ACTIONS` in `src/shared/keyboard-settings.ts`;
  - `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts`;
  - the settings registry in `src/shared/settings-mcp.ts`;
  - `BUILTIN_RESIDENT_SETTINGS`;
  - the hash routes in `src/web/workflows/useWorkflowRoute.ts`.

## 5. Implementation steps

1. **Docs heading.** Add a `## Task kinds` heading above the chat, plan and scout text in
   `docs/dispatch-and-backlog.md`. Fix any inbound links that `node scripts/check-doc-links.mjs` reports.
2. **Manifest.** `copilot/manifest.json`, validated by `CopilotManifestSchema` in
   `src/shared/copilot.ts` (a new file, browser-safe). It is an ordered list of sections
   `{id, title, budgetTokens, source}`, where `source` is one of:
   - `{doc, anchors[]}`
   - `{registry: "keyboard" | "flags" | "settings" | "residents" | "routes"}`
   - `{recipes: "copilot/recipes"}`

   The sections cover the source plan's list (section 2, "What goes in it"), including a
   "Copilot rules" section from `copilot/rules.md`.
3. **Recipes.**
   - Write 30 to 50 files under `copilot/recipes/*.md`. Each has a title, numbered steps and a
     closing `Source: docs/<file>.md#<anchor>` line.
   - Seed them from the 32 eval questions in the source plan, so every eval row has a recipe.
4. **Generator.** `scripts/copilot-knowledge.ts`:
   - Reads the manifest. Extracts each doc section by heading anchor, using the same slug rule
     as `check-doc-links.mjs` (import or share its resolver rather than copy it).
   - Renders the registry sections deterministically, sorted.
   - Concatenates everything with section headers.
   - Estimates tokens as `ceil(bytes / 3.5)`. It fails a section over its budget, fails the total
     over 45,000, and warns over 40,000.
   - Writes `src/server/copilot/knowledge.generated.ts`, which exports `COPILOT_DIGEST`,
     `COPILOT_DIGEST_HASH` (sha256). The app version is not baked in: the Phase 2 contributor
     adds `SERVICE_VERSION` at launch, so a release version bump never makes the module stale.
   - Writes `dist/copilot/docs-index.json` with `{version, sections: [{key: "path#anchor", path,
     anchor, title, text}]}` for every `docs/*.md` (C7).
   - Exports `renderCopilotKnowledge()` for the freshness test.
   - Add `npm run copilot-knowledge`, and run it in the build script so the index lands in `dist/`.
5. **Index reader.** `src/server/copilot/docs-index.ts`:
   - Loads the JSON lazily.
   - Exposes `searchDocs(query, limit = 8)`, which is a lexical score over title and text.
   - Exposes `readDocSection(path, anchor, page)`, capped at 6K tokens per page.
   - Refuses keys that are not in the index, which also refuses path traversal.
6. **Tools.**
   - Register `copilot_search_docs` and `copilot_read_doc` in `src/mcp/server.ts` with
     `readOnlyHint`. They post to `/mcp/copilot/docs/search` and `/mcp/copilot/docs/read`.
   - The routes use `requireFeature(COPILOT_FLAG_ID)` and a signed live caller (the same helper
     family as `sessionControlCaller`).
   - Phase 2 narrows the caller to Copilot through C3. Until then the tools are attached to no
     task kind, so only tests call them.
7. **Flag.** Declare `copilot` (preview) with a protected `sessionSetting` reason: "Copilot cannot
   switch itself off." Mirror the id in `e2e/fixtures/feature-flag-registry.ts`.
8. **Docs.**
   - Create `docs/copilot.md`, linked from `docs/README.md`, with a "Knowledge pack" section on
     how to regenerate it and the cap. Phases 2 to 5 add their sections to this file.
   - List the flag in `docs/feature-flags.md`.

## 6. Data and compatibility

- **Outputs.** One new generated module and one new `dist/` file. No database change.
- **Bundle size.** The docs index adds about 3.3 MB to `dist/`.

## 7. Tests and verification

`test/copilot-knowledge.test.ts`:
- the committed module equals `renderCopilotKnowledge()` output;
- output is deterministic;
- every recipe `Source:` anchor resolves;
- a fixture over budget fails;
- the total cap fails;
- the estimate is within 15% of a committed token count for one fixture, measured once by hand
  (the test never calls a tokenizer service).

Tool route tests:
- search ranking returns the expected anchor for five sample queries;
- paging works;
- an unknown key and a traversal attempt are refused;
- the route answers 404 with the flag off.

**Commands:** `npm run copilot-knowledge`, `npm run typecheck`, `npm run lint`,
`npm run konsistent`, `npm test`, `npm run build`, `npm run smoke`, and
`node scripts/check-doc-links.mjs`.

## 8. Merge and exit criteria

The phase is done when:
- the digest is between 30K and 45K estimated tokens;
- the freshness test passes;
- every recipe anchor resolves;
- the tools pass their tests;
- `dist/copilot/docs-index.json` is present after `npm run build`.

## 9. Downstream handoff

Phase 2 relies on these:
- `COPILOT_DIGEST` and `COPILOT_DIGEST_HASH`;
- `searchDocs` and `readDocSection`;
- the tool names;
- the flag id.

Changes to them must keep these exports. Changing content only means regenerating.

## 10. Cross-phase audit

- **Checked against C2, C4 and C7.**
- **The source plan said "a CI check in the gates job".** The repository's freshness convention is
  a unit test, which CI runs in its unit shards. This phase follows the repository, and the
  source plan's wording was updated to match.
