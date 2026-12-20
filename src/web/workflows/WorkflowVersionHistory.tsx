import { useFeatureFlag } from "../useFeatureFlag.ts";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useEffect, useRef, useState } from "react";
import type {
  PersonaView,
  SessionAction,
  WorkflowVersion,
  WorkflowVersionMetadata,
} from "@shared/workflow.ts";
import {
  personaSnapshotIsOutdated,
  sessionActionCompletionLabel,
  sessionActionSnapshotIsOutdated,
  routingLine,
  workflowPublishedByLabel,
} from "@shared/workflow.ts";
import { WorkflowCanvas } from "./WorkflowCanvas.tsx";
import { InspectorFooter } from "./pipeline-bits.tsx";
import { snapshotRoutingLabel } from "./node-execution.ts";
import { workflowRequest } from "./workflowApi.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import {
  clearRequestedWorkflowVersion,
  readRequestedWorkflowVersion,
} from "./workflowSelection.ts";

export function WorkflowVersionDetail({
  version,
  personas,
  sessionActions = [],
  onBindVersion,
}: {
  version: WorkflowVersion;
  personas: PersonaView[];
  sessionActions?: SessionAction[];
  onBindVersion?: (version: WorkflowVersion) => void;
}): React.JSX.Element {
  const accessPreview = useFeatureFlag(PERSONA_REPOSITORY_ACCESS_FLAG_ID);
  // Who published it, while the MCP authoring preview is on: the Library, or a session a person approved.
  const authoring = useFeatureFlag(WORKFLOW_MCP_AUTHORING_FLAG_ID);
  const publishedBy = authoring ? workflowPublishedByLabel(version.publishedBy) : null;
  const live = new Map(personas.map((persona) => [persona.id, persona]));
  const liveActions = new Map(sessionActions.map((action) => [action.id, action]));
  return (
    <div className="workflow-version-detail">
      {onBindVersion && (
        <Tooltip label="Run this published version against a session">
          <button className="btn workflow-version-bind" onClick={() => onBindVersion(version)}>
            Bind this version
          </button>
        </Tooltip>
      )}
      <WorkflowCanvas
        graph={version.graph}
        personas={personas}
        sessionActions={sessionActions}
        readOnly
        compact
      />
      {/* OUTSIDE the canvas, deliberately. Inspector is not in the persisted graph and gains
          no node here; this is the compact non-interactive note that says the version ends
          with it, drawn from the same policy projection the pipeline footer reads. */}
      <InspectorFooter policy={version.completionPolicy} />
      <dl>
        {publishedBy && <div><dt>Published by</dt><dd>{publishedBy}</dd></div>}
        <div><dt>Trigger</dt><dd>{version.bindingDefaults.triggerMode}</dd></div>
        <div><dt>Delivery</dt><dd>{version.bindingDefaults.deliveryMode}</dd></div>
        <div><dt>Maximum repair rounds</dt><dd>{version.bindingDefaults.maxRepairRounds}</dd></div>
        <div><dt>Repair resumption</dt><dd>{version.resumptionPolicy}</dd></div>
        <div><dt>Final gate</dt><dd>{version.completionPolicy.kind}</dd></div>
        {version.completionPolicy.kind === "inspector" && (
          <>
            <div><dt>On findings</dt><dd>{version.completionPolicy.onFindings}</dd></div>
            <div><dt>Missing PR</dt><dd>{version.completionPolicy.missingPrAction}</dd></div>
          </>
        )}
      </dl>
      {version.graph.nodes.filter((node) => node.kind === "persona").map((node) => {
        if (node.kind !== "persona") return null;
        const current = live.get(node.persona.sourcePersonaId);
        const outdated = personaSnapshotIsOutdated(node.persona, current);
        return (
          <details key={node.id} className="workflow-version-persona">
            <Tooltip label={`Show the guidance ${node.persona.name} was published with`}>
              <summary>
                {node.persona.name} · revision {node.persona.sourceRevision}
                {!current ? " · source unavailable" : outdated ? " · outdated" : ""}
                {current !== undefined && current.archivedAt !== null ? " · archived source" : ""}
              </summary>
            </Tooltip>
            {/* Two lines, never one merged answer, and one block rather than two loose
                paragraphs. The snapshot records what the Persona recommended when this
                version was cut; the override records what the workflow chose. A version that
                printed only the winner could not tell an operator whether editing the Persona
                would change anything - and it would not. */}
            <div className="workflow-version-routing">
              {(accessPreview || node.persona.repositoryAccess === "read") && <p>{node.persona.repositoryAccess === "read" ? "Read-only repository access" : "No repository access"}</p>}
              <p>Persona default · {snapshotRoutingLabel(node.persona)}</p>
              <p>
                {node.executionOverride
                  ? `Workflow override · ${routingLine(node.executionOverride.runner, node.executionOverride.model, node.executionOverride.effort)}`
                  : "No workflow override · this node runs the Persona default above"}
              </p>
            </div>
            <pre>{node.persona.guidanceMarkdown}</pre>
          </details>
        );
      })}
      {/* The action's frozen prompt, beside the frozen guidance above it. A version that
          typed an instruction into a session has to be able to show WHICH instruction, or
          its audit trail stops at "an action ran". */}
      {version.graph.nodes.map((node) => {
        if (node.kind !== "session_action") return null;
        const current = liveActions.get(node.action.sourceSessionActionId);
        const outdated = sessionActionSnapshotIsOutdated(node.action, current);
        return (
          <details key={node.id} className="workflow-version-persona">
            <Tooltip label={`Show the instruction ${node.action.name} was published with`}>
              <summary>
                {node.action.name} · revision {node.action.sourceRevision}
                {!current ? " · source unavailable" : outdated ? " · outdated" : ""}
                {current !== undefined && current.archivedAt !== null ? " · archived source" : ""}
              </summary>
            </Tooltip>
            <p>
              {node.action.requiredSkillId
                ? `Requires the ${node.action.requiredSkillId} skill`
                : "No required skill"}
              {" · "}
              {/* The capability table's sentence, so a snapshot frozen under a kind this
                  build learned later is described by what it actually proves. A ternary's
                  `else` would report every future adapter as a session-turn completion, and a
                  version history that misstates a published guarantee is the worst place for
                  it: the run it describes has already happened. */}
              {`Completes when ${sessionActionCompletionLabel(node.action.completion)
                .toLocaleLowerCase("en-US")}`}
            </p>
            <pre>{node.action.promptMarkdown}</pre>
          </details>
        );
      })}
    </div>
  );
}

/**
 * How many version rows the history shows before its list scrolls. `styles.css` sizes
 * `.workflow-version-list` to this many rows through `--workflow-version-rows`, which the list
 * sets from here, so the number lives in one place. Every publish adds a row, and a long-lived
 * workflow left uncapped pushed the selected version's canvas a screen or more below the list
 * that opened it.
 */
export const VISIBLE_WORKFLOW_VERSION_ROWS = 5;

export function WorkflowVersionHistory({
  workflowId,
  versions,
  personas,
  sessionActions = [],
  builtin = false,
  onBindVersion,
}: {
  workflowId?: string;
  versions: WorkflowVersionMetadata[];
  personas: PersonaView[];
  sessionActions?: SessionAction[];
  /**
   * A shipped version was not published on this machine, so it carries `publishedAt: 0`.
   * Printing that instant renders 1970 beside the flagship workflow; say what it is instead,
   * the way every other surface prints "Built-in" where it would print a row's dates.
   */
  builtin?: boolean;
  onBindVersion?: (version: WorkflowVersion) => void;
}): React.JSX.Element {
  const authoring = useFeatureFlag(WORKFLOW_MCP_AUTHORING_FLAG_ID);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<WorkflowVersion | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // A version opened from elsewhere (a run's "open version" link) can be any row, including
  // one below the fold of the capped list. Scroll the LIST, and only the list, so the active
  // row is visible; `scrollIntoView` would also move the rail and the page around it.
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>("button.active");
    if (!list || !row) return;
    const bounds = list.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    if (box.top < bounds.top) list.scrollTop += box.top - bounds.top;
    else if (box.bottom > bounds.bottom) list.scrollTop += box.bottom - bounds.bottom;
  }, [selectedId]);

  useEffect(() => {
    if (!workflowId || selectedId) return;
    const requested = readRequestedWorkflowVersion(workflowId);
    const metadata = versions.find((version) => version.version === requested);
    if (!metadata) return;
    clearRequestedWorkflowVersion();
    setSelectedId(metadata.id);
  }, [selectedId, versions, workflowId]);

  useEffect(() => {
    const metadata = versions.find((version) => version.id === selectedId);
    if (!metadata) {
      setSelected(null);
      setLoading(false);
      setError(null);
      return;
    }
    let current = true;
    setSelected(null);
    setLoading(true);
    setError(null);
    void workflowRequest<WorkflowVersion>(`/api/workflows/${metadata.workflowId}/versions/${metadata.version}`)
      .then((version) => {
        if (current) setSelected(version);
      })
      .catch((caught) => {
        if (current) setError(caught instanceof Error ? caught.message : "Could not load workflow version");
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => { current = false; };
  }, [selectedId, versions]);

  return (
    <section className="workflow-version-history">
      <h4>Published versions</h4>
      {versions.length === 0 && <p>No published versions yet.</p>}
      {/* Overlay scrollbars stay hidden until scrolled, so without this line nothing would
          say the list holds more than the rows it shows. */}
      {versions.length > VISIBLE_WORKFLOW_VERSION_ROWS && (
        <p>{versions.length} versions, newest first. Scroll the list for older ones.</p>
      )}
      <div
        ref={listRef}
        className="workflow-version-list"
        style={{ "--workflow-version-rows": VISIBLE_WORKFLOW_VERSION_ROWS } as React.CSSProperties}
      >
        {versions.map((version) => {
          // On the meta line, before the date, so the fixed row height holds; the detail repeats it whole.
          const publishedBy = authoring ? workflowPublishedByLabel(version.publishedBy) : null;
          return (
            <Tooltip key={version.id} label={selectedId === version.id ? `Hide version ${version.version}` : `Show what version ${version.version} contains`}>
              <button className={selectedId === version.id ? "active" : ""} onClick={() => setSelectedId(selectedId === version.id ? null : version.id)}>
                <strong>Version {version.version}</strong>
                <span>{builtin
                  ? "Built-in · ships with this build"
                  : `Draft r${version.sourceDraftRevision} · ${publishedBy ? `${publishedBy} · ` : ""}${new Date(version.publishedAt).toLocaleString()}`}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      {loading && <p>Loading version…</p>}
      {error && <p className="wf-error" role="alert">{error}</p>}
      {selected && (
        <WorkflowVersionDetail
          version={selected}
          personas={personas}
          sessionActions={sessionActions}
          onBindVersion={onBindVersion}
        />
      )}
    </section>
  );
}
