import { useState } from "react";
import { DEFAULT_PR_PATH_RULES, DEFAULT_PR_SIZE_LIMITS } from "@shared/cost-parts.ts";
import { CostDashboardConfigPatchSchema, type CostDashboardConfig } from "@shared/cost-dashboard.ts";
import type { CostDashboardSettings } from "../../useCostDashboard.ts";
import { Tooltip } from "../Tooltip.tsx";
import { ReadError } from "./bits.tsx";

/** How large a pull request is: the two limits, and the files whose lines do not count. */
export function CostSizeSettings({ settings }: { settings: CostDashboardSettings }): React.JSX.Element {
  const { config, loadError, retry, save } = settings;
  return (
    <section className="cost-section" aria-labelledby="cost-sizes">
      <header className="cost-section-head"><h3 id="cost-sizes">Pull request sizes</h3></header>
      <p className="settings-hint">
        Size is the number of changed lines that count: code and tests, without documentation or the files listed here.
      </p>
      {loadError && <ReadError what="these settings" error={loadError} retry={retry} />}
      {config && <SizeForm config={config} save={save} />}
    </section>
  );
}

export function SizeForm({ config, save }: { config: CostDashboardConfig; save: CostDashboardSettings["save"] }): React.JSX.Element {
  const [low, setLow] = useState(String(config.sizeBands.low));
  const [medium, setMedium] = useState(String(config.sizeBands.medium));
  const [paths, setPaths] = useState(config.ignoredPaths.join("\n"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next: CostDashboardConfig = {
    sizeBands: { low: Number(low), medium: Number(medium) },
    ignoredPaths: paths.split("\n").map((path) => path.trim()).filter(Boolean),
  };
  // Values saved elsewhere replace only the fields nobody has changed. The ones sent from here
  // replace nothing, because whatever differs from them by now was typed later.
  const [shown, setShown] = useState(config);
  const [sent, setSent] = useState<CostDashboardConfig | null>(null);
  if (JSON.stringify(config) !== JSON.stringify(shown)) {
    const follow = (field: (of: CostDashboardConfig) => string, set: (value: string) => void) => {
      if (field(next) === field(shown) && !(sent && field(config) === field(sent))) set(field(config));
    };
    follow(({ sizeBands }) => String(sizeBands.low), setLow);
    follow(({ sizeBands }) => String(sizeBands.medium), setMedium);
    follow(({ ignoredPaths }) => ignoredPaths.join("\n"), setPaths);
    setShown(config);
    setSent(null);
  }
  const parsed = CostDashboardConfigPatchSchema.safeParse(next);
  const problem = parsed.success ? null : parsed.error.issues[0]!;
  const problemText = problem && (problem.path[0] === "ignoredPaths"
    ? `${next.ignoredPaths[Number(problem.path[1])] ?? "The list"}: ${problem.message}`
    : problem.path.length > 1 ? "Each limit is a whole number of lines, from 1 to 1,000,000." : problem.message);
  const changed = JSON.stringify(next) !== JSON.stringify(config);
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!parsed.success || saving) return;
    setSaving(true);
    setSent(next);
    setError(null);
    const failure = await save({
      ...(JSON.stringify(next.sizeBands) !== JSON.stringify(config.sizeBands) ? { sizeBands: next.sizeBands } : {}),
      ...(JSON.stringify(next.ignoredPaths) !== JSON.stringify(config.ignoredPaths) ? { ignoredPaths: next.ignoredPaths } : {}),
    });
    setSaving(false);
    setError(failure);
  };
  const reset = (): void => {
    setLow(String(DEFAULT_PR_SIZE_LIMITS.low));
    setMedium(String(DEFAULT_PR_SIZE_LIMITS.medium));
    setPaths(DEFAULT_PR_PATH_RULES.ignored.join("\n"));
  };
  return (
    <form className="cost-sizes" onSubmit={(event) => void submit(event)}>
      <div className="cost-size-limits" data-anchor="cost/size-bands">
        <label className="cost-field"><span>Low, up to</span>
          <input type="number" className="settings-select" min={1} step={1} value={low} onChange={(event) => setLow(event.target.value)} /></label>
        <label className="cost-field"><span>Medium, up to</span>
          <input type="number" className="settings-select" min={2} step={1} value={medium} onChange={(event) => setMedium(event.target.value)} /></label>
        <span className="cost-note">lines. Anything larger is high.</span>
      </div>
      <label className="cost-paths" data-anchor="cost/ignored-paths">
        <span>Files that do not count, one pattern on each line</span>
        <textarea rows={8} spellCheck={false} value={paths} onChange={(event) => setPaths(event.target.value)} />
        <span className="cost-note"><code>dist/</code> is a folder anywhere, <code>*.lock</code> a file name anywhere, and <code>docs/old/*.svg</code> a path from the top of the repository.</span>
      </label>
      {(problemText || (error && changed)) && <p className="settings-error" role="alert">{problemText ?? `Not saved: ${error}`}</p>}
      <div className="cost-controls">
        <Tooltip label="Use these sizes. Lines are counted again in the background when the files change">
          <button type="submit" className="btn btn-send" disabled={!changed || !parsed.success || saving}>{saving ? "Saving…" : "Save sizes"}</button>
        </Tooltip>
        <Tooltip label="Fill in the values Mission Control started with, without saving them">
          <button type="button" className="btn btn-ghost" onClick={reset}>Use defaults</button>
        </Tooltip>
      </div>
    </form>
  );
}
