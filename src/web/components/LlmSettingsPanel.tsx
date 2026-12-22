import { useContext, useState } from "react";
import { FOREMAN_MODEL_ROLES, FOREMAN_MODEL_SPECS } from "@shared/foreman-models.ts";
import type { ForemanModelRole } from "@shared/foreman-models.ts";
import { INSPECTOR_MODEL_SPEC, inspectorEffortShown } from "@shared/inspector.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { liveLlmJobIds, LLM_JOB_SPECS } from "@shared/llm-jobs.ts";
import type { LlmJobId } from "@shared/llm-jobs.ts";
import {
  GEMINI_TRANSPORT_ENV_VAR,
  GEMINI_TRANSPORTS,
  isGeminiTransport,
  isLlmRunnerId,
  LLM_RUNNER_ENV_VAR,
  pickableLlmProviders,
  unreadableLlmProviderReason,
} from "@shared/llm.ts";
import type { GeminiTransport, LlmRunnerId, ResolvedLlmRunner } from "@shared/llm.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { Tooltip } from "./Tooltip.tsx";
import type { ForemanConfigPatch, InspectorConfigPatch } from "@shared/protocol.ts";
import type { ForemanState } from "../useForeman.ts";
import { LocalReviewNotice } from "./LocalReviewNotice.tsx";
import type { InspectorState } from "../useInspector.ts";
import type { LlmProviderView } from "@shared/types.ts";
import type { LlmState } from "../useLlm.ts";
import type { HarnessesState } from "../useHarnesses.ts";
import { TaskKindDefaultsGroup } from "./TaskKindDefaults.tsx";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { modelSlotColumns, modelSlotRow, ProviderSelect, SettingsMatrix } from "./SettingsMatrix.tsx";

// The Models category: which provider does the app's OWN offline work, and on which model.
//
// Two questions, and the panel keeps them apart because the code does. A runner answers
// "how is a model called" and is app-wide; a job answers "which model" and is per call.
// Folding them into one control would mean you could not run titling on a cheap local
// provider while reviewing with Claude, which is the whole reason the axes are separate
// (`@shared/llm.ts`).
//
// It edits three blobs - `llm`, `foreman` and `inspector` - and that is a deliberate
// reversal. The rule it used to follow was "each panel owns the config it writes", which
// bought a clean writer boundary and cost the operator the only question worth bringing to
// this page: what is this app spending, and on whose account? Answering it meant visiting
// three panels and holding three inherit rules in your head. So the page moved to follow the
// QUESTION, and the writer boundary is preserved a level down instead: each group commits
// through the hook that owns its blob (`llm.update`, `foreman.update`, `inspector.update`),
// every patch carries only the keys it is changing, and every server merge is per key. Two
// tabs editing different groups still commute.
//
// What is NOT here, and is not a gap in that claim: a Persona's model and an Ensemble
// judge's. Those are a field on a row in an unbounded list, one per Persona - not an app
// setting with a fixed place on a settings page. Foreman's per-harness BACKLOG DISPATCH
// models are absent for a different reason: they choose what a launched agent runs as, which
// is the dispatch ladder, not a call this app makes on its own account. They stay on
// Foreman's Launches tab.

export function LlmSettingsPanel({
  state,
  harnesses,
  foreman,
  inspector,
}: {
  state: LlmState;
  /**
   * The harnesses config, SHARED with the rest of Settings rather than polled again here.
   *
   * `SettingsPage` already holds one instance for the Harnesses panel, and a second poller
   * over the same blob would be two optimistic writers racing each other's reads - the exact
   * lost update `useHarnesses`'s edit counter exists to prevent, reintroduced one component
   * over.
   */
  harnesses: HarnessesState;
  /**
   * Foreman's own state, passed down for the same reason.
   *
   * A second poller would be a second idea of the truth on one screen: this panel and the
   * Foreman panel would answer "what is Review running as?" from two reads taken seconds
   * apart, and the write path would have two optimistic caches to reconcile.
   */
  foreman: ForemanState;
  /** The Inspector's, for the same reason again. */
  inspector: InspectorState;
}): React.JSX.Element {
  const { config, status, update, error } = state;
  const flags = useContext(FeatureFlagsContext);
  const jobs = liveLlmJobIds((flag) => resolveFeatureFlag(flag, flags));
  const columns = modelSlotColumns();
  const runners = status?.runners ?? [];
  /**
   * What a row's own provider change just reset, per job.
   *
   * Held here rather than derived, because after the write there is nothing left to derive
   * from - the model is simply empty again, which is indistinguishable from never having set
   * one. Dropping a configured id with no explanation is the failure this exists to avoid;
   * the next edit to that row clears the line.
   */
  const [reset, setReset] = useState<Partial<Record<LlmJobId, string>>>({});

  return (
    <section className="settings-section">
      {/* The dispatch defaults are the most frequently customized controls on this page, so
          they lead rather than sitting after every app-owned model call. */}
      <TaskKindDefaultsGroup state={harnesses} />

      <p className="settings-hint">
        The remaining sections configure Mission Control's own model work - naming an untitled
        task, rewriting a prompt into the sentence on a card, judging a stuck session, and
        reviewing a pull request. These calls are independent of the agent in a card. Each row
        chooses its own provider and model, while Inherit follows the app-wide provider default.
      </p>

      {/* The daemon has not answered. Said out loud, because everything below falls back to
          the shipped defaults, and presenting those as the daemon's answer tells the operator
          the app is running as something it may well not be. */}
      {!config && (
        <p className="settings-warn inspector-unknown">
          Can't reach the daemon, so what these calls actually run as is unknown. The controls
          below are showing defaults, not its current state.
        </p>
      )}

      <div className="foreman-models" data-anchor="models/jobs">
        <p className="settings-group-label">Background jobs</p>
        <p className="settings-hint foreman-models-hint">
          Most are a single cheap call with a deterministic fallback behind them - if the model
          can't be reached, you get a rougher title or a terser digest, never an error. The
          ensemble comparison is a review instead: if it can't produce a valid ranking, it fails
          the comparison rather than guessing a winner. Leave a row on Inherit to accept the
          value shown in it.
        </p>
        <p className="settings-hint foreman-models-hint">
          Each job can run on its own provider - name a task with Claude while compacting
          Workflow context with Codex. Pinning a model pins its provider, literally: choosing a
          model on an Inherit row records the provider it belongs to, so later default changes
          leave that row alone. Changing a row's OWN provider works the other way and sends that
          row's model back to Inherit, unless the new provider offers the same id.
        </p>
        <AppWideProviderField
          stored={config?.runner ?? ""}
          resolved={status?.runner}
          providers={runners}
          geminiEnabled={resolveFeatureFlag(GEMINI_INTEGRATION_FLAG_ID, flags)}
          disabled={!config}
          onCommit={async (runner) => {
            await update({ runner });
            // Foreman's roles and the Inspector's review inherit this too, but live behind
            // their own hooks; re-read them so their Inherit rows name the new provider now
            // rather than a poll interval later.
            await Promise.all([foreman.refresh(), inspector.refresh()]);
          }}
        />
        <SettingsMatrix
          caption="Background jobs, and what each one runs on"
          columns={columns}
          rows={jobs.map((job) =>
            modelSlotRow({
              key: `llm-${job}`,
              anchor: `models/job-${job}`,
              spec: LLM_JOB_SPECS[job],
              fixedModels: LLM_JOB_SPECS[job].fixedModels,
              originalProviderOnly: LLM_JOB_SPECS[job].originalProviderOnly === true,
              providers: runners,
              runnerValue: config?.runners[job] ?? "",
              runnerResolved: status?.jobRunners[job],
              // The app-wide resolution, which is exactly what `llmJobRunner` falls back to
              // when a job has no override - so it is what this row's Inherit option means.
              inheritedRunner: status?.runner,
              modelValue: config?.models[job] ?? "",
              modelResolved: status?.models[job],
              disabled: !config,
              reset: reset[job] ?? null,
              effort: !LLM_JOB_SPECS[job].fixedThinking ? {
                value: config?.efforts?.[job] ?? null,
                onCommit: (value) => void update({ efforts: { [job]: value } }),
              } : undefined,
              onCommit: (patch) => {
                const dropped =
                  patch.model === "" && patch.runner !== undefined
                    ? (config?.models[job] ?? "")
                    : "";
                setReset((prev) => ({
                  ...prev,
                  [job]: dropped
                    ? `${dropped} isn't offered by this provider, so this job is back on Inherit.`
                    : undefined,
                }));
                // Empty is STORED as empty, the same rule Foreman's and the Inspector's
                // fields follow: it means "clear my override and go back to the ladder", and
                // dropping it from the patch would leave the old id in place while the box
                // looks cleared. Both halves go in ONE write, so a provider change and the
                // model reset it forces can never land as two states an operator sees.
                void update({
                  ...(patch.runner !== undefined ? { runners: { [job]: patch.runner } } : {}),
                  ...(patch.model !== undefined ? { models: { [job]: patch.model } } : {}),
                });
              },
            }),
          )}
        />
        <p className="settings-hint foreman-models-hint">
          Model choices come from the provider selected in each row. Reasoning effort applies to
          the selected model. Provider default lets the provider choose.
        </p>
      </div>

      {/* The rest of what this app spends on its own account, in the order the page's copy
          names them: the background jobs above, then Foreman's four roles, then the
          Inspector's one review. */}
      <ForemanModelsGroup
        foreman={foreman} providers={runners} appWide={status?.runner}
      />

      <InspectorModelGroup
        inspector={inspector} providers={runners} appWide={status?.runner}
      />

      {resolveFeatureFlag(GEMINI_INTEGRATION_FLAG_ID, flags) && (
        <GeminiTransportGroup
          stored={config?.geminiTransport ?? ""}
          resolved={status?.geminiTransport}
          disabled={!config}
          onCommit={async (geminiTransport) => {
            await update({ geminiTransport });
            await inspector.refresh();
          }}
        />
      )}

      <p className="settings-hint llm-elsewhere">
        A Persona's model, and an Ensemble judge's, stay on the Persona - there is one per row
        rather than a fixed slot, so they live in <strong>Workflows</strong>. The models Foreman
        launches a backlog <em>task</em> with are a dispatch choice rather than a call this app
        makes on its own account, and stay under <strong>Foreman</strong>.
      </p>

      {error && <p className="settings-error">{error}</p>}
    </section>
  );
}

/**
 * Foreman's four roles: a group-level provider, and a row per role that may override it.
 *
 * Three rungs rather than the background jobs' two, and the extra one is why this group
 * leads with a row of its own: "Inherit" on a role row means Foreman's value, not the
 * app-wide one, and a grid that did not show what was being inherited would make the word
 * unreadable. That first row is editable - it is a real setting, not a readout - which is
 * why it is not marked `inherited`; that flag is for a muted, uneditable line.
 */
function ForemanModelsGroup({
  foreman,
  providers,
  appWide,
}: {
  foreman: ForemanState;
  providers: LlmProviderView[];
  /** What the app-wide provider default resolved to - what Foreman's OWN Inherit option means. */
  appWide: ResolvedLlmRunner | undefined;
}): React.JSX.Element {
  const { config, status, update, error } = foreman;
  const [reset, setReset] = useState<Partial<Record<ForemanModelRole, string>>>({});
  /**
   * What a role's Inherit option resolves to: Foreman's group-level answer.
   *
   * Taken WHOLE from the daemon, which resolved it through every layer the browser cannot
   * see. It used to be rebuilt here as `{ id: status.runner, source: "config", unknown: null }`
   * from the bare id, and that discarded the one case the id cannot carry: a stored provider
   * this build does not have. Such a value inherits the app-wide answer, so the reconstructed
   * object drew that inherited provider as Foreman's own deliberate choice, with nothing on
   * screen saying which saved id had been dropped - on the one row that has no `unknown` line
   * of its own to fall back on.
   */
  const groupRunner: ResolvedLlmRunner | undefined = status?.groupRunner ?? appWide;
  /** The stored group provider, when this build cannot resolve it. Said out loud, below. */
  const unreadableGroup = status?.groupRunner?.unknown ?? null;

  return (
    <div className="foreman-models" data-anchor="models/foreman">
      <p className="settings-group-label">Foreman</p>
      <p className="settings-hint foreman-models-hint">
        Foreman spawns a fresh, isolated call for each of these. Review and Verify read a
        transcript, a diff and a policy and judge them, so they are the expensive pair; Triage
        is the cheap router that keeps most sessions away from Review at all, and Backlog reads
        the task list once per change. Each row may run somewhere different - keep the deep pair
        on one account and the cheap pair on another - or leave it on Inherit and follow the row
        above it.
      </p>
      <SettingsMatrix
        caption="Foreman's four model roles, and what each one runs on"
        columns={modelSlotColumns()}
        rows={[
          {
            key: "foreman-group",
            label: "All roles",
            blurb: "What every role below runs on unless it has chosen for itself.",
            cells: {
              provider: (
                <ProviderSelect
                  id="foreman-provider"
                  name="Foreman provider"
                  tooltip="Which provider Foreman's model roles run through when they have not chosen their own. Inherit follows the app-wide provider default."
                  value={config?.runner ?? ""}
                  inherited={appWide}
                  providers={providers}
                  disabled={!config}
                  // Nothing is cleared here. A role that has pinned a model has had its
                  // provider recorded beside it - either because it was pinned through this
                  // panel, or because `setForemanConfig` materialised the outgoing one on the
                  // way past - so this select disturbs only the roles still inheriting. The
                  // old control wiped all four model boxes on every change, which was the
                  // only way to keep a pair valid when there was one provider for all of
                  // them, and is now a deletion of choices nobody asked to lose.
                  onCommit={(next) => void update({ runner: next })}
                />
              ),
              model: <span className="settings-hint">Per role below.</span>,
            },
            // The same sentence `modelSlotRow` gives a role whose own override cannot be
            // read, in the same place, because it is the same failure one rung up.
            note: unreadableGroup
              ? (
                <span className="settings-matrix-reset">
                  {`${unreadableLlmProviderReason(unreadableGroup)}, so Foreman's roles are inheriting the app-wide one instead.`}
                </span>
              )
              : undefined,
          },
          ...FOREMAN_MODEL_ROLES.map((role) => {
            const spec = FOREMAN_MODEL_SPECS[role];
            return modelSlotRow({
              key: `foreman-${role}`,
              anchor: null,
              spec,
              // "Review" is Foreman's here and the Inspector's further down the same page.
              nameScope: "Foreman",
              providers,
              runnerValue: config?.[spec.runnerKey] ?? "",
              runnerResolved: status?.roleRunners?.[role],
              // Foreman's group-level answer, NOT the app-wide one: that is the rung
              // directly under a role, and it is what selecting Inherit here actually gives.
              inheritedRunner: groupRunner,
              modelValue: config?.[spec.configKey] ?? "",
              modelResolved: status?.models?.[role],
              disabled: !config,
              reset: reset[role] ?? null,
              effort: {
                value: config?.efforts?.[role] ?? null,
                onCommit: (value) => void update({ efforts: { [role]: value } }),
              },
              onCommit: (patch) => {
                const dropped =
                  patch.model === "" && patch.runner !== undefined
                    ? (config?.[spec.configKey] ?? "")
                    : "";
                setReset((prev) => ({
                  ...prev,
                  [role]: dropped
                    ? `${dropped} isn't offered by this provider, so this role is back on Inherit.`
                    : undefined,
                }));
                // Only the keys being changed, never a round-trip of the whole blob:
                // `setForemanConfig` spreads a patch at the top level, so a stale sibling
                // read from an earlier poll would be written back over a newer value.
                void update({
                  ...(patch.runner !== undefined ? { [spec.runnerKey]: patch.runner } : {}),
                  ...(patch.model !== undefined ? { [spec.configKey]: patch.model } : {}),
                } as ForemanConfigPatch);
              },
            });
          }),
        ]}
      />
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * The Inspector's single review model - the one call in the app that writes somewhere public.
 *
 * A one-row grid rather than a pair of fields, so it reads as another slot in the same table
 * and inherits the same vocabulary: Inherit means the app-wide provider default, pinning a model pins
 * its provider, and a pair that cannot be honoured says so in the row.
 */
function InspectorModelGroup({
  inspector,
  providers,
  appWide,
}: {
  inspector: InspectorState;
  providers: LlmProviderView[];
  appWide: ResolvedLlmRunner | undefined;
}): React.JSX.Element {
  const { config, model, runner, update, error } = inspector;
  const [reset, setReset] = useState<string | null>(null);
  return (
    <div className="foreman-models" data-anchor="models/inspector">
      <p className="settings-group-label">GitHub Inspector</p>
      <p className="settings-hint foreman-models-hint">
        Local review and GitHub review use the same provider and model. Choose Dry run or Live
        under <strong>GitHub Inspector</strong> to control whether reviews post to GitHub.
      </p>
      <SettingsMatrix
        caption="GitHub Inspector's review call, and what it runs on"
        columns={modelSlotColumns()}
        rows={[
          modelSlotRow({
            key: "inspector",
            anchor: null,
            spec: INSPECTOR_MODEL_SPEC,
            nameScope: "Inspector",
            providers,
            runnerValue: config?.runner ?? "",
            runnerResolved: runner ?? undefined,
            inheritedRunner: appWide,
            modelValue: config?.model ?? "",
            modelResolved: model ?? undefined,
            disabled: !config,
            reset,
            effort: {
              // Never chosen is not "Provider default" here: a review then runs at the
              // Inspector's own default where this model offers it, and the control shows
              // what will be used.
              value: config ? inspectorEffortShown(config.effort, runner?.id, model?.id) : null,
              onCommit: (effort) => void update({ effort }),
            },
            onCommit: (patch) => {
              const dropped =
                patch.model === "" && patch.runner !== undefined ? (config?.model ?? "") : "";
              setReset(
                dropped
                  ? `${dropped} isn't offered by this provider, so the review model is back on Inherit.`
                  : null,
              );
              void update({
                ...(patch.runner !== undefined ? { runner: patch.runner } : {}),
                ...(patch.model !== undefined ? { model: patch.model } : {}),
              } as InspectorConfigPatch);
            },
          }),
        ]}
      />
      <LocalReviewNotice inspector={inspector} />
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * The app-wide provider: what every row on this page that says Inherit runs on, unless a
 * group in between (Foreman's All roles) has chosen. "Default" stores nothing and follows
 * `MISSION_LLM_RUNNER`, then the shipped default; a provider chosen here outranks the
 * environment. A preview provider is offered only while its flag is on, and a saved one stays
 * selected (with a note) while it is off, so turning the flag back on restores it untouched.
 */
function AppWideProviderField({
  stored,
  resolved,
  providers,
  geminiEnabled,
  disabled,
  onCommit,
}: {
  stored: string;
  resolved: ResolvedLlmRunner | undefined;
  providers: LlmProviderView[];
  geminiEnabled: boolean;
  disabled: boolean;
  onCommit: (next: LlmRunnerId | "") => Promise<void>;
}): React.JSX.Element {
  const trimmed = stored.trim();
  const selected = isLlmRunnerId(trimmed) ? trimmed : "";
  const pickable = pickableLlmProviders(providers, geminiEnabled, trimmed);
  const labelOf = (id: string | undefined): string =>
    providers.find((provider) => provider.id === id)?.label ?? id ?? "";
  const running = resolved ? labelOf(resolved.id) : null;
  return (
    <div className="llm-app-wide-provider">
      <label className="persona-chip-field">
        <span>Default provider</span>
        <Tooltip label={`What every Inherit row runs on. Default follows ${LLM_RUNNER_ENV_VAR}, then Claude Code; a provider chosen here outranks the environment.`}>
          <select
            aria-label="Default provider"
            className="field-input"
            value={selected}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value;
              void onCommit(isLlmRunnerId(next) ? next : "");
            }}
          >
            <option value="">Default{running && !selected ? ` - ${running}` : ""}</option>
            {pickable.map((provider) => (
              <option key={provider.id} value={provider.id}>{provider.label}</option>
            ))}
          </select>
        </Tooltip>
      </label>
      {resolved?.unknown ? (
        <p className="settings-matrix-reset">
          {`${unreadableLlmProviderReason(resolved.unknown)}, so every Inherit row is running on ${running} instead.`}
        </p>
      ) : resolved?.source === "env" ? (
        <p className="settings-hint">{`From ${LLM_RUNNER_ENV_VAR} in the daemon's environment. Choosing a provider here outranks it.`}</p>
      ) : null}
      {running && <p className="settings-hint">Running as: {running}</p>}
    </div>
  );
}

const GEMINI_TRANSPORT_LABEL: Record<GeminiTransport, string> = {
  headless: "Antigravity CLI (headless)",
  sdk: "Gen AI SDK",
};

/**
 * How a call that runs on Gemini reaches it: the operator's own Antigravity CLI (`agy`), or the
 * Gen AI SDK in-process. One control for every row above that resolves to Gemini, shown only while
 * the `gemini-integration` preview flag is on. The stored value survives the flag being
 * turned off; this is simply not drawn then, because nothing runs on Gemini.
 */
function GeminiTransportGroup({
  stored,
  resolved,
  disabled,
  onCommit,
}: {
  /** The saved choice, or "" to follow `MISSION_GEMINI_TRANSPORT` and then the default. */
  stored: string;
  /** What the daemon will use, or undefined until it answers. */
  resolved: GeminiTransport | undefined;
  disabled: boolean;
  onCommit: (next: GeminiTransport | "") => void;
}): React.JSX.Element {
  const selected = isGeminiTransport(stored) ? stored : "";
  return (
    <div className="foreman-models" data-anchor="models/gemini-transport">
      <p className="settings-group-label">Gemini transport</p>
      <p className="settings-hint foreman-models-hint">
        The Antigravity CLI uses its own Google sign-in with telemetry off. Mission Control
        denies tool requests except for read-only repository tools during local review. The Gen AI
        SDK needs{" "}
        <code>GEMINI_API_KEY</code> (or Vertex AI settings) in Mission Control's environment, and
        in return validates structured replies and accepts image evidence.
      </p>
      <label className="persona-chip-field">
        <span>Transport</span>
        <Tooltip label={`How calls on Gemini are made. Default follows ${GEMINI_TRANSPORT_ENV_VAR}, then the Antigravity CLI.`}>
          <select
            aria-label="Gemini transport"
            className="field-input"
            value={selected}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value;
              onCommit(isGeminiTransport(next) ? next : "");
            }}
          >
            <option value="">Default{resolved && !selected ? ` - ${GEMINI_TRANSPORT_LABEL[resolved]}` : ""}</option>
            {GEMINI_TRANSPORTS.map((transport) => (
              <option key={transport} value={transport}>{GEMINI_TRANSPORT_LABEL[transport]}</option>
            ))}
          </select>
        </Tooltip>
      </label>
      {resolved && (
        <p className="settings-hint">Running as: {GEMINI_TRANSPORT_LABEL[resolved]}</p>
      )}
    </div>
  );
}
