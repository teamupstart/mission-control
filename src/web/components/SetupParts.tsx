import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Pieces of the Setup checklist that other settings surfaces reuse, so a pill, a copyable command
 * and a remedy notice look and read the same wherever they appear. Settings > Setup and the
 * Headless mode setup sub-menu both draw them.
 */

export function CopyCommand({ argv, note }: { argv: readonly string[]; note: string }): React.JSX.Element {
  const text = argv.join(" ");
  const copy = useCopyFeedback({ resetOn: text });
  return (
    <>
      <div className="setup-command">
        <code>{text}</code>
        <Tooltip label={copy.copied ? COPY_FEEDBACK_LABEL : note}>
          <button type="button" className="btn btn-ghost" onClick={() => void copy.copy(text)}>
            {copy.copied ? COPY_FEEDBACK_LABEL : "Copy"}
          </button>
        </Tooltip>
      </div>
      {copy.error && <span className="settings-error">{copy.error}</span>}
    </>
  );
}

export function RemedyNotice({
  tone,
  detail,
  hint,
  role = "status",
}: {
  tone: "attention" | "error";
  detail: string;
  hint?: string;
  /** `alert` for a failure a person must hear about at once, such as an action that just failed. */
  role?: "status" | "alert";
}): React.JSX.Element {
  return (
    <div className={`setup-launch-notice is-${tone}`} role={role}>
      <strong>{detail}</strong>
      {hint && <span>{hint}</span>}
    </div>
  );
}

/** The small status word on a Setup row. `satisfied` is green, `missing` and `needs-setup` amber, `unknown` muted. */
export function SetupStatusPill({ state, children }: {
  state: "satisfied" | "missing" | "needs-setup" | "unknown";
  children: React.ReactNode;
}): React.JSX.Element {
  return <span className={`setup-status setup-status-${state}`}>{children}</span>;
}
