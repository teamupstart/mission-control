# Phase 4: Authoring & Execution Pages (Library, Workflows, Runs, Ensembles, Ship Log & Scouts)

## 1. Outcome & Value

Brings all authoring and execution destinations (`#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`) into Orca's clean, dense IDE aesthetic: hairline two-pane rails, flat workspace headers, crisp Lucide icons, monochrome primary verbs, consistent React Flow canvas chrome, and refined run ladders and archive readers.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 3 and 5; disjoint TSX files and CSS sections).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Library & Authoring Surfaces (`src/web/library/*.tsx`, `WorkflowLibrary`, `WorkflowCanvas`, `WorkflowNode`, `WorkflowProperties`, `PipelineEditor`, `PersonaLibrary`, `PersonaEditor`, `SessionActionLibrary`, `SessionActionEditor`, `CommandLibrary`):**
   - Restyle Library shelves, asset rail, workspace header, property chips, and overflow menus with Orca `1px` hairlines, `28px` toolbar actions, quiet active rows, and Lucide icons.
   - Polish React Flow `WorkflowCanvas` nodes, handles, minimap, and property inspector using `--canvas-*` and Orca card tokens while strictly keeping non-color cues required by `test/styles-contrast.test.ts` (`.workflow-runtime-fail .workflow-node::before`, `stroke-dasharray`, `.wf-run-pruned`, `.workflow-node:focus-within`, `.lib-chip.is-danger .lib-chip-v { font-weight }`, `.lib-chip.is-attention .lib-chip-v { font-weight }`).
2. **Execution & Runs (`ExecutionPage.tsx`, `WorkflowRuns.tsx`, `PipelineRuns.tsx`, `PipelineRunView.tsx`, `RunsKindTabs.tsx`, `WorkflowLadder.tsx`, `RunPipeline.tsx`, `WorkflowEvidenceComposer.tsx`):**
   - Restyle Runs rail, kind switcher tabs, run record panes (`worklist`, `deliveries`, `evidence`, `intent`, `completion`), blocker worklist, and evidence cards with Orca's pill tabs and flat hairline panels.
3. **Ensembles (`EnsembleRuns.tsx`, `src/web/ensembles/*.tsx`):**
   - Restyle ensemble list, member comparison, artifacts, timeline, and decision dossier with flat neutral cards and monochrome primary adopt action.
4. **Ship Log & Scouts (`ShipLogPage.tsx`, `src/web/components/scouts/*.tsx`):**
   - Restyle cross-repo adoption ledger table/filters and Scouts archive list/reader to match Orca's crisp table/list typography and Lucide icons.

### Explicit Non-Goals
- Do **not** alter Topbar, Console, Board, or Line Strip (Phase 2).
- Do **not** touch overlays/modals owned by Phase 3 or Settings/Residents/Copilot/Achievements owned by Phase 5.
- Do **not** alter URL hash routes (`useWorkflowRoute.ts`), workflow graph semantics, or archive integrity checks.

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 role tokens, `Icon.tsx`, and Orca skins, plus Phase 2's `--topbar-h` and pill-tab patterns.
- `src/web/styles.css` sections owned by Phase 4: Runs Monitor / Record / Evidence / Blocker Worklist (~lines 1592-3131), Ensembles (~lines 16927-19205), Library (~lines 19206-19491, ~20731-23976), Workflows & Pipelines (~lines 20028-20730), Scouts (~lines 43101-43789).
- `test/workflow-builder-electron.test.ts`, `test/workflow-ladder-*.test.ts`, and `test/styles-contrast.test.ts` (lines 102-112) pin workflow builder layout and non-color state indicators.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-4/` for:
     - `library-and-workflow-canvas.html` (Library shelves + Workflow Canvas & Properties inspector)
     - `runs-and-ensembles.html` (Runs monitor with pill panes + Blocker Worklist + Ensemble decision dossier)
     - `shiplog-and-scouts.html` (Ship Log adoption table + Scouts archive reader)
   - Present mockup paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Library & 4 Authoring Editors:**
   - Update `src/web/library/*.tsx`, `WorkflowLibrary`, `WorkflowCanvas`, `WorkflowNode`, `PipelineEditor`, `PersonaLibrary`, `SessionActionLibrary`, `CommandLibrary`, and their `styles.css` blocks.
3. **Restyle Runs & Pipelines Execution Pages:**
   - Update `ExecutionPage`, `WorkflowRuns`, `PipelineRuns`, `RunsKindTabs`, `WorkflowLadder`, and their `styles.css` blocks.
4. **Restyle Ensembles, Ship Log & Scouts:**
   - Update `EnsembleRuns`, `src/web/ensembles/*.tsx`, `ShipLogPage.tsx`, `src/web/components/scouts/*.tsx`, and their `styles.css` blocks.
5. **Run unit, Electron workflow-builder, and targeted E2E tests.**

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. Preserves all hash routes (`#/library/*`, `#/runs/*`, `#/ensembles/*`, `#/shipped`, `#/scouts/*`) and non-color workflow failure cues.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/workflow-ladder-actions.test.ts test/workflow-ladder-checks.test.ts test/workflow-ladder-render.test.ts test/styles-contrast.test.ts test/style-literals.test.ts test/styles-tokens.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-builder-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/a11y-workflows.spec.ts
```

## 8. Merge & Exit Criteria

- Operator approved Phase 4 mockups before coding; no mockups committed.
- All workflow builder Electron tests, contrast non-color assertions, and targeted E2E specs pass.
- Redacted Dark & Light PR screenshots of Library, Workflow Canvas, Runs, Ensembles, and Scouts attached to the PR.

## 9. Downstream Handoff

- Disjoint from Phases 3 and 5; no downstream phase depends on Phase 4. Preserves all Phase 1 and Phase 2 shared contracts.

## 10. Cross-Phase Audit Record

- Audited against Phases 1-3 and Phase 5: zero TSX file overlap, disjoint `styles.css` line ranges, and explicit preservation of `test/styles-contrast.test.ts` workflow non-color regex guards.
