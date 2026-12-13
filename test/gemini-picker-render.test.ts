import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { HarnessesConfigSchema } from "../src/shared/protocol.ts";
import type { TaskSourceInstance, TaskSourcesView } from "../src/shared/task-source.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { TaskKindDefaultsGroup } from "../src/web/components/TaskKindDefaults.tsx";
import { SourceCard } from "../src/web/components/TaskSourcesPanel.tsx";
import { ScheduleEditor } from "../src/web/components/schedules/ScheduleEditor.tsx";
import {
  EnsembleDispatch,
  useEnsembleLaunch,
} from "../src/web/ensembles/dispatch/EnsembleDispatch.tsx";
import {
  freshEnsembleDraft,
  getConfigPath,
  setConfigPath,
} from "../src/web/ensembles/dispatch/config.ts";
import { mkSchedule, mkScheduleTemplate } from "./helpers/schedule-fixture.ts";
import type { TaskSourcesState } from "../src/web/useTaskSources.ts";

function renderWithGeminiFlag(enabled: boolean, element: React.ReactElement): string {
  const value = enabled
    ? { ...FEATURE_FLAGS_DEFAULTS, overrides: { [GEMINI_INTEGRATION_FLAG_ID]: true } }
    : FEATURE_FLAGS_DEFAULTS;
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value }, element));
}

function selectMarkup(html: string, ariaLabel: string): string {
  const marker = `aria-label="${ariaLabel}"`;
  const at = html.indexOf(marker);
  assert.ok(at >= 0, `expected control with ${marker}`);
  const start = html.lastIndexOf("<select", at);
  const end = html.indexOf("</select>", at);
  assert.ok(start >= 0 && end > start, `malformed select for ${marker}`);
  return html.slice(start, end + "</select>".length);
}

test("TaskKindDefaults hides Gemini when off, shows it when on, and retains saved Gemini defaults", () => {
  const baseConfig = HarnessesConfigSchema.parse({});
  const stateOf = (config = baseConfig) => ({ config, update: async () => {}, error: null });

  const offHtml = renderWithGeminiFlag(false, createElement(TaskKindDefaultsGroup, { state: stateOf() }));
  const shipOff = selectMarkup(offHtml, "Agent for ship tasks");
  assert.doesNotMatch(shipOff, /value="gemini"/);

  const onHtml = renderWithGeminiFlag(true, createElement(TaskKindDefaultsGroup, { state: stateOf() }));
  const shipOn = selectMarkup(onHtml, "Agent for ship tasks");
  assert.match(shipOn, /<option value="gemini">Gemini \(Antigravity\)<\/option>/);

  const savedConfig = HarnessesConfigSchema.parse({
    kindDefaults: {
      ship: { agent: "gemini", model: null, effort: null },
    },
  });
  const retainedHtml = renderWithGeminiFlag(
    false,
    createElement(TaskKindDefaultsGroup, { state: stateOf(savedConfig) }),
  );
  const shipRetained = selectMarkup(retainedHtml, "Agent for ship tasks");
  assert.match(shipRetained, /<option value="gemini" selected="">Gemini \(Antigravity\)<\/option>/);
  // Other rows without saved Gemini still hide it while the flag is off.
  const planRetained = selectMarkup(retainedHtml, "Agent for plan tasks");
  assert.doesNotMatch(planRetained, /value="gemini"/);
});

test("SourceCard hides Gemini when off, shows it when on, and retains saved Gemini selections", () => {
  const mkSource = (agent: "claude" | "gemini" | null): TaskSourceInstance =>
    ({
      id: "src-1",
      kind: "github-issues",
      label: "widgets bugs",
      enabled: false,
      repoRoot: "/repo/widgets",
      intervalMs: 900_000,
      keepUpdated: false,
      defaults: { kind: "ship", agent, priority: null, labels: [], enabled: true },
      maxPerSweep: 25,
      writeback: { onPrOpened: false, onCompleted: false, resolve: false },
      config: {},
    }) as TaskSourceInstance;

  const mkState = (src: TaskSourceInstance): TaskSourcesState => {
    const view: TaskSourcesView = {
      revision: "fixture",
      sources: [src],
      kinds: [{ kind: "github-issues", label: "GitHub issues", blurb: "Files open issues." }],
      status: [],
      writeback: [],
      repositories: [],
    };
    return {
      view,
      save: async () => true,
      sweep: async () => null,
      preflight: async () => null,
      forget: async () => {},
      retryWriteback: async () => 0,
      saving: false,
      sweeping: new Set(),
      retrying: new Set(),
      error: null,
      refresh: async () => {},
    } as unknown as TaskSourcesState;
  };

  const renderSource = (enabled: boolean, agent: "claude" | "gemini" | null) => {
    const src = mkSource(agent);
    return renderWithGeminiFlag(
      enabled,
      createElement(SourceCard, {
        src,
        kindLabel: "GitHub issues",
        status: undefined,
        repos: [],
        now: Date.now(),
        onChange: () => {},
        onRemove: () => {},
        state: mkState(src),
      }),
    );
  };

  const offSelect = selectMarkup(renderSource(false, "claude"), "Agent for tasks this source files");
  assert.doesNotMatch(offSelect, /value="gemini"/);

  const onSelect = selectMarkup(renderSource(true, "claude"), "Agent for tasks this source files");
  assert.match(onSelect, /<option value="gemini">Gemini \(Antigravity\)<\/option>/);

  const retainedSelect = selectMarkup(renderSource(false, "gemini"), "Agent for tasks this source files");
  assert.match(retainedSelect, /<option value="gemini" selected="">Gemini \(Antigravity\)<\/option>/);
});

test("ScheduleEditor reflects Gemini flag on agent and inherited effort pickers and retains saved Gemini", () => {
  const renderEditor = (enabled: boolean, schedule: ReturnType<typeof mkSchedule> | null) =>
    renderWithGeminiFlag(
      enabled,
      createElement(ScheduleEditor, {
        schedule,
        workflowSummaries: [],
        onSaved: () => {},
        onCancel: () => {},
      }),
    );

  // Flag off: Gemini omitted; inherited schedule offers portable effort levels (low/medium/high).
  const offHtml = renderEditor(false, null);
  assert.doesNotMatch(offHtml, /<option value="gemini"/);
  assert.match(offHtml, /<option value="high">high<\/option>/);

  // Flag on: Gemini offered; inherited schedule offers no fresh effort levels because Gemini lacks effort.
  const onHtml = renderEditor(true, null);
  assert.match(onHtml, /<option value="gemini">Gemini \(Antigravity\)<\/option>/);
  assert.doesNotMatch(onHtml, /<option value="high">high<\/option>/);

  // Flag off with saved Gemini schedule: Gemini option is retained as selected.
  const savedHtml = renderEditor(
    false,
    mkSchedule({ template: mkScheduleTemplate({ agent: "gemini", effort: null }) }),
  );
  assert.match(savedHtml, /<option value="gemini" selected="">Gemini \(Antigravity\)<\/option>/);
});

test("EnsembleDispatch Roster offers MCP-capable Gemini only while its flag is on, retaining saved rows", () => {
  const renderEnsemble = (enabled: boolean, savedAgent: "gemini" | null) => {
    const draft = freshEnsembleDraft();
    const members = structuredClone(getConfigPath(draft.config, "members")) as Record<string, unknown>[];
    if (savedAgent) {
      members[0] = { ...members[0], agent: savedAgent, model: null, effort: null };
    }
    const ensemble = { ...draft, config: setConfigPath(draft.config, "members", members) };
    function Harness() {
      const launch = useEnsembleLaunch({
        compose: { repoRoot: "/repo/widgets", title: "", intent: "Compare approaches", attachments: [] },
        ensemble,
        onEnsembleChange: () => {},
        uploading: false,
        onLaunched: () => {},
      });
      return createElement(EnsembleDispatch, {
        ensemble,
        onEnsembleChange: () => {},
        personas: [],
        workflowSummaries: [],
        launch,
      });
    }
    return renderWithGeminiFlag(enabled, createElement(Harness));
  };

  // Fresh row with flag off: no Gemini.
  const freshOff = selectMarkup(renderEnsemble(false, null), "Candidate 1 agent");
  assert.doesNotMatch(freshOff, /value="gemini"/);

  // Fresh row with flag on: Phase 3 gave Gemini a Mission MCP launch, so it is a candidate.
  const freshOn = selectMarkup(renderEnsemble(true, null), "Candidate 1 agent");
  assert.match(freshOn, /<option value="gemini">Gemini \(Antigravity\)<\/option>/);
  assert.match(freshOn, /value="claude"/);
  assert.match(freshOn, /value="codex"/);

  // Saved Gemini row: retained in Candidate 1, while fresh Candidate 2 still excludes Gemini.
  const savedHtml = renderEnsemble(false, "gemini");
  const candidate1 = selectMarkup(savedHtml, "Candidate 1 agent");
  const candidate2 = selectMarkup(savedHtml, "Candidate 2 agent");
  assert.match(candidate1, /<option value="gemini" selected="">Gemini \(Antigravity\)<\/option>/);
  assert.doesNotMatch(candidate2, /value="gemini"/);
});
