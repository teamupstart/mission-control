import { HARNESS_LAUNCHED_TASK_KINDS, BUILTIN_WORKFLOW_DEFAULTS, TASK_KIND_INFO, type KindWorkflowDefaults } from "@shared/task.ts";
import type { WorkflowSettingsPatch } from "@shared/protocol.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import type { WorkflowConfig, WorkflowEngine, WorkflowSummary } from "@shared/workflow.ts";
import type { WorkflowConfirmRequest } from "../workflows/WorkflowConfirmModal.tsx";
import { ConsoleCard } from "./settings-console.tsx";
import { Tooltip } from "./Tooltip.tsx";

// Which engine's workflows new tasks get by default. The card is there only while the Workflows V2
// preview is on, because the choice has no effect without it.

type Named = Pick<WorkflowSummary, "id" | "name" | "engine">;

export interface DefaultMove {
  what: string;
  from: string;
  /** What it uses after the switch, or null when it stays with a workflow you chose. */
  to: string | null;
}

/** What changes when V2 becomes the default, by kind of task, and the kinds that stay as you set them. */
export function movesToV2(configured: KindWorkflowDefaults, workflows: readonly Named[]): DefaultMove[] {
  const { v1, v2 } = BUILTIN_WORKFLOW_DEFAULTS;
  const name = (id: string): string => {
    const workflow = workflows.find((item) => item.id === id);
    return workflow ? workflowDisplayName(workflow) : "Unavailable workflow";
  };
  const moves = HARNESS_LAUNCHED_TASK_KINDS.flatMap((kind): DefaultMove[] => {
    const { label } = TASK_KIND_INFO[kind];
    const what = `${label[0]!.toUpperCase()}${label.slice(1)} tasks`;
    const chosen = configured[kind];
    if (chosen !== undefined) return [{ what, from: chosen === null ? "None" : name(chosen), to: null }];
    // Kinds without a workflow of their own have none in V2 either.
    return v1.kinds[kind] === null ? [] : [{ what, from: name(v1.kinds[kind]), to: name(v2.kinds[kind]!) }];
  });
  const review = { from: name(v1.kinds.ship!), to: name(v2.kinds.ship!) };
  return [
    ...moves,
    { what: "Plans kept on this machine", from: name(v1.localPlan), to: name(v2.localPlan) },
    { what: "Repository setup", ...(typeof configured.ship === "string"
      ? { from: `${name(configured.ship)}, or ${review.from} when that one opens no pull request`, to: `${name(configured.ship)}, or ${review.to}` }
      : review) },
    { what: "Ship it", ...review },
  ];
}

const ENGINES: ReadonlyArray<{ engine: WorkflowEngine; label: string; hint: string }> = [
  { engine: "v1", label: "V1", hint: "New tasks use Mission Control's V1 workflows" },
  { engine: "v2", label: "V2", hint: "New tasks use Mission Control's V2 workflows. You see what changes first" },
];

export function DefaultEngineCard({ config, workflows, busy, onSave, onConfirm }: {
  config: WorkflowConfig | null;
  workflows: readonly Named[];
  busy: boolean;
  onSave: (patch: WorkflowSettingsPatch) => Promise<void>;
  onConfirm: (request: WorkflowConfirmRequest) => void;
}): React.JSX.Element {
  const chosen: WorkflowEngine = config?.useV2ByDefault ? "v2" : "v1";

  const choose = (engine: WorkflowEngine): void => {
    if (!config || engine === chosen) return;
    if (engine === "v1") return void onSave({ useV2ByDefault: false });
    onConfirm({
      title: "Use V2 workflows by default",
      body: "New tasks, and the Ship it button, use these workflows from now on:",
      details: <MovesList moves={movesToV2(config.kindWorkflowDefaults, workflows)} />,
      confirmLabel: "Use V2",
      confirmHint: "New tasks that follow Mission Control's default get a V2 workflow",
      closeHint: "Close and keep V1 as the default (Escape)",
      cancelHint: "Keep V1 as the default",
      onConfirm: () => void onSave({ useV2ByDefault: true }),
    });
  };

  return (
    <ConsoleCard title="Default workflows" anchor="workflows/default-engine">
      <fieldset className="sc-field sc-seg">
        <legend className="sc-field-label">New tasks use</legend>
        <div className="sc-seg-row">
          {ENGINES.map(({ engine, label, hint }) => (
            <Tooltip key={engine} label={hint}>
              <label className={`sc-seg-opt${config && chosen === engine ? " is-on" : ""}`}>
                <input
                  type="radio"
                  name="workflow-default-engine"
                  value={engine}
                  checked={config !== null && chosen === engine}
                  disabled={!config || busy}
                  onChange={() => choose(engine)}
                />
                <span>{label}</span>
              </label>
            </Tooltip>
          ))}
        </div>
      </fieldset>
      <p className="settings-hint">
        For every kind of task that follows Mission Control's own default, plans kept on this
        machine, repository setup and Ship it. A workflow you chose for a kind in Settings › Tasks
        stays, and so do recurring missions and tasks that are already there.
      </p>
    </ConsoleCard>
  );
}

export function MovesList({ moves }: { moves: readonly DefaultMove[] }): React.JSX.Element {
  return (
    <>
      <dl className="wf-default-moves">
        {moves.map(({ what, from, to }) => (
          <div key={what}>
            <dt>{what}</dt>
            <dd>{to === null ? `${from} (your own choice, stays)` : <>{from} <span aria-hidden="true">→</span><span className="sr-only"> becomes </span> <strong>{to}</strong></>}</dd>
          </div>
        ))}
      </dl>
      <p>Kinds you set yourself, recurring missions and queued tasks stay as they are.</p>
    </>
  );
}
