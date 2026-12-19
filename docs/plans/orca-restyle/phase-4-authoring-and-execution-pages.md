# Phase 4: Authoring & Execution Pages (Library, Workflows, Runs, Ensembles, Ship Log & Scouts)

## 1. Outcome & Value

Brings all authoring and execution destinations (`#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`) into Orca's clean, dense IDE aesthetic: hairline two-pane rails, flat workspace headers, crisp `<Icon />` vector glyphs, monochrome primary verbs, consistent React Flow canvas chrome, and refined run ladders and archive readers.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 3 and 5; disjoint TSX files and `styles.css` section banners).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Library & Authoring Surfaces (`src/web/library/*.tsx`, `WorkflowLibrary`, `WorkflowCanvas`, `WorkflowNode`, `WorkflowProperties`, `PipelineEditor`, `PersonaLibrary`, `PersonaEditor`, `SessionActionLibrary`, `SessionActionEditor`, `CommandLibrary`):**
   - Restyle Library shelves, asset rail, workspace header, property chips, and overflow menus with Orca `1px` hairlines, `28px` toolbar actions, quiet active rows, and `<Icon />`.
   - Polish React Flow `WorkflowCanvas` nodes, handles, minimap, and property inspector using `--canvas-*` and Orca card tokens while strictly keeping non-color cues required by `test/styles-contrast.test.ts` (`.workflow-runtime-fail .workflow-node::before`, `stroke-dasharray`, `.wf-run-pruned`, `.workflow-node:focus-within`, `.lib-chip.is-danger .lib-chip-v { font-weight }`, `.lib-chip.is-attention .lib-chip-v { font-weight }`).
2. **Execution & Runs (`ExecutionPage.tsx`, `WorkflowRuns.tsx`, `PipelineRuns.tsx`, `PipelineRunView.tsx`, `RunsKindTabs.tsx`, `WorkflowLadder.tsx`, `RunPipeline.tsx`, `WorkflowEvidenceComposer.tsx`):**
   - Restyle Runs rail, kind switcher tabs, run record panes (`worklist`, `deliveries`, `evidence`, `intent`, `completion`), blocker worklist, and evidence cards with Orca's pill tabs and flat hairline panels.
3. **Ensembles (`EnsembleRuns.tsx`, `src/web/ensembles/*.tsx`):**
   - Restyle ensemble list, member comparison, artifacts, timeline, and decision dossier with flat neutral cards and monochrome primary adopt action (leaving Dispatch's `.dispatch-mode-toggle` / `.ensemble-dispatch` to Phase 3).
4. **Ship Log & Scouts (`ShipLogPage.tsx`, `src/web/components/scouts/*.tsx`):**
   - Restyle cross-repo adoption ledger table/filters and Scouts archive list/reader to match Orca's crisp table/list typography and `<Icon />`.
5. **Playwright E2E coverage (required by `AGENTS.md`):**
   - Add or extend Playwright specs covering Phase 4 surfaces (e.g., extending `e2e/specs/a11y-workflows.spec.ts` or adding `e2e/specs/orca-authoring-pages.spec.ts`) asserting visible controls, preserved accessible names on icon-only buttons, pill run pane switching, and non-color workflow state cues across Library, Runs, Ensembles, Ship Log, and Scouts.

### Explicit Non-Goals
- Do **not** alter Topbar, Console, Board, or Line Strip (Phase 2).
- Do **not** touch Dispatch's `/* Dispatch: Single/Ensemble toggle + strategy config */` or other overlays owned by Phase 3.
- Do **not** touch `/* ---- resident profiles (#/residents) ---- */` or Settings/Copilot/Achievements owned by Phase 5.
- Do **not** alter URL hash routes (`useWorkflowRoute.ts`), workflow graph semantics, or archive integrity checks.

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 role tokens, `<Icon />` / `ICON_SIZES`, and Orca skins, plus Phase 2's `--topbar-h` and pill-tab patterns.
- **Disjoint `styles.css` ownership (by banner & selector prefix):**
  - `/* ---- runs monitor ... ---- */`, `/* ---- the run record ... ---- */`, `/* ---- the Evidence pane ---- */`, `/* ---- the frozen image preview ---- */`, `/* ---- the Blocker Worklist ... ---- */`, and Runs intent adoption (`.wf-run-*`, `.run-*`, `.blocker-*`, `.evidence-*`)
  - `/* ---- ensembles (list, detail, Best-of-N result, dispatch) ---- */` up to (and excluding) `/* Dispatch: Single/Ensemble toggle + strategy config */` (`.ensemble-*`, excluding `.ensemble-dispatch`)
  - `/* ---- the Library page ---- */`, `/* ---- workflows page + Persona library ---- */`, `/* ---- Pipelines ... ---- */`, `/* ---- the Ship log ... ---- */`, `/* ---- workspace header ... ---- */`, `/* ---- property chips ---- */`, `/* ---- Library › Commands ---- */`, `/* ---- pipeline editor ... ---- */`, `/* ---- workflow image evidence ---- */` (`.lib-*`, `.workflow-*`, `.wf-*`, `.persona-*`, `.pipeline-*`, `.shiplog-*`, `.cmd-*`, explicitly excluding `/* ---- resident profiles (#/residents) ---- */`)
  - `/* ---- Scouts: the archive dossier ---- */` and `/* ---- Scouts: the narrow fold ---- */` (`.scouts-*`)
- `test/workflow-builder-electron.test.ts`, `test/workflow-ladder-*.test.ts`, and `test/styles-contrast.test.ts` pin workflow builder layout and non-color state indicators.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-4/` for:
     - `library-and-workflow-canvas.html` (Library shelves + Workflow Canvas & Properties inspector)
     - `runs-and-ensembles.html` (Runs monitor with pill panes + Blocker Worklist + Ensemble decision dossier)
     - `shiplog-and-scouts.html` (Ship Log adoption table + Scouts archive reader)
   - Present mockup paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Library & 4 Authoring Editors:**
   - Update `src/web/library/*.tsx`, `WorkflowLibrary`, `WorkflowCanvas`, `WorkflowNode`, `PipelineEditor`, `PersonaLibrary`, `SessionActionLibrary`, `CommandLibrary`, and their owned `styles.css` banners.
3. **Restyle Runs & Pipelines Execution Pages:**
   - Update `ExecutionPage`, `WorkflowRuns`, `PipelineRuns`, `RunsKindTabs`, `WorkflowLadder`, and their owned `styles.css` banners.
4. **Restyle Ensembles, Ship Log & Scouts:**
   - Update `EnsembleRuns`, `src/web/ensembles/*.tsx`, `ShipLogPage.tsx`, `src/web/components/scouts/*.tsx`, and their owned `styles.css` banners.
5. **Add/extend Playwright specs and verify:**
   - Add or extend Playwright E2E specs asserting visible authoring/execution controls, preserved accessible names, and non-color workflow cues; run unit, Electron workflow-builder, and Playwright tests.
   - **Last Group C phase check:** Before finalizing the PR, check whether Phases 3 and 5 have already merged to `main`. If both have merged (so Phase 4 finishes the full restyle), ask the developer: `"Should this feature get a 'what's new' card?"` and only add an entry to `src/server/whats-new-registry.ts` if they say yes.

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. Preserves all hash routes (`#/library/*`, `#/runs/*`, `#/ensembles/*`, `#/shipped`, `#/scouts/*`) and non-color workflow failure cues.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/workflow-ladder-actions.test.ts test/workflow-ladder-checks.test.ts test/workflow-ladder-render.test.ts test/styles-contrast.test.ts test/style-literals.test.ts test/styles-tokens.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-builder-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/a11y-workflows.spec.ts
```
(Also run any newly added Phase 4 Playwright spec file.)

## 8. Merge & Exit Criteria

- Operator approved Phase 4 mockups before coding; no mockups committed.
- New/extended Playwright spec, workflow builder Electron tests, contrast non-color assertions, and targeted E2E specs pass.
- Redacted Dark & Light PR screenshots of Library, Workflow Canvas, Runs, Ensembles, and Scouts attached to the PR.
- If Phases 3 and 5 have already merged to `main`, developer has been asked the What's New card question.

## 9. Downstream Handoff

- Disjoint from Phases 3 and 5; no downstream phase depends on Phase 4. Preserves all Phase 1 and Phase 2 shared contracts.

## 10. Cross-Phase Audit Record

- Revision 2: Verified zero TSX file overlap and explicit preservation of `test/styles-contrast.test.ts` workflow non-color regex guards.
- Revision 3 (Inspector round 1 reconciliation): Added mandatory Playwright spec step; replaced stale `styles.css` line ranges with verified section banners and selector prefixes (explicitly excluding `.ensemble-dispatch` for Phase 3 and `resident profiles` for Phase 5); pinned `<Icon />` API; added merge-order-safe What's New check for whichever Group C phase lands last.
