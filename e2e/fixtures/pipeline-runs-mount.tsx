// Mounts the real `PipelineRuns` monitor inside `ExecutionPage` and `RunsKindTabs` while
// `CONDUCTOR_INTEGRATION_ENABLED` is off in the shipped dashboard bundle.
//
// Loaded only by Playwright through the development dashboard's `/@fs/` route, never by the
// product build (same isolation pattern as `e2e/fixtures/dispatch-mount.tsx`). The mounted
// surface inherits the running dashboard's real `styles.css`, active `data-skin`, and
// `OverlayHost` without adding any test hook to product code or flipping the hidden
// `CONDUCTOR_INTEGRATION_ENABLED` switch.
import { StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ArrowRight } from "lucide-react";

import {
  pipelineRepoKey,
  type PipelineCommission,
  type PipelineRun,
} from "../../src/shared/pipeline.ts";
import { Icon } from "../../src/web/components/Icon.tsx";
import { OverlayHost, useOverlayHost } from "../../src/web/components/Overlay.tsx";
import { Tooltip } from "../../src/web/components/Tooltip.tsx";
import { PipelineRuns } from "../../src/web/pipelines/PipelineRuns.tsx";
import { RunsKindTabs } from "../../src/web/pipelines/RunsKindTabs.tsx";
import { ExecutionPage } from "../../src/web/workflows/ExecutionPage.tsx";
import type { PipelineRunAddress } from "../../src/web/workflows/useWorkflowRoute.ts";

export interface PipelineRunsFixtureState {
  runs: PipelineRun[];
  commissions: PipelineCommission[];
  selected?: PipelineRunAddress | null;
  selectedCommissionId?: string | null;
}

function MountedPipelinesPage({
  initial,
  expose,
  onOpenSettings,
}: {
  initial: PipelineRunsFixtureState;
  expose: (set: (next: PipelineRunsFixtureState) => void) => void;
  onOpenSettings: () => void;
}): React.JSX.Element {
  const overlays = useOverlayHost();
  const [state, setState] = useState<PipelineRunsFixtureState>(initial);
  expose(setState);

  return (
    <OverlayHost value={overlays}>
      <div
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 9999,
          display: "flex",
          flexDirection: "column",
          background: "var(--bg)",
          overflow: "auto",
        }}
      >
        <ExecutionPage
          title="Pipelines"
          blurb="Features an external SDLC engine is driving, in the repositories you observe."
          actions={(
            <Tooltip label="Which repositories are observed, and whether the engine was found, in Settings">
              <button
                type="button"
                className="btn btn-ghost wf-settings-link"
                onClick={onOpenSettings}
              >
                Conductor settings
                <Icon icon={ArrowRight} size="sm" />
              </button>
            </Tooltip>
          )}
        >
          <RunsKindTabs
            kind="pipelines"
            workflowRuns={1}
            pipelineRuns={state.runs.length + state.commissions.length}
            onKind={() => undefined}
          />
          <PipelineRuns
            runs={state.runs}
            commissions={state.commissions}
            selectedCommissionId={state.selectedCommissionId ?? null}
            onSelectCommission={(commissionId) =>
              setState((prev) => ({
                ...prev,
                selected: null,
                selectedCommissionId: commissionId,
              }))
            }
            selected={state.selected ?? null}
            onSelect={(run) =>
              setState((prev) => ({
                ...prev,
                selected: {
                  repoKey: pipelineRepoKey(run.provider, run.repoRoot),
                  slug: run.slug,
                },
                selectedCommissionId: null,
              }))
            }
            onOpenSettings={onOpenSettings}
          />
        </ExecutionPage>
      </div>
    </OverlayHost>
  );
}

export interface PipelineRunsMount {
  update(next: PipelineRunsFixtureState): void;
  getSettingsClicks(): number;
  unmount(): void;
}

export function mountPipelineRunsHarness(initial: PipelineRunsFixtureState): PipelineRunsMount {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  let setState: (next: PipelineRunsFixtureState) => void = () => {};
  let settingsClicks = 0;

  root.render(
    <StrictMode>
      <MountedPipelinesPage
        initial={initial}
        expose={(setter) => {
          setState = setter;
        }}
        onOpenSettings={() => {
          settingsClicks += 1;
        }}
      />
    </StrictMode>,
  );

  return {
    update: (next) => setState(next),
    getSettingsClicks: () => settingsClicks,
    unmount: () => {
      root.unmount();
      host.remove();
    },
  };
}
