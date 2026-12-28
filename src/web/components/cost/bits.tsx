import type { ReactNode } from "react";
import type { CostAmount } from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { fmtShare } from "../../lib/cost-view.ts";
import { fmtUsd } from "../../lib/format.ts";
import { Tooltip } from "../Tooltip.tsx";

/**
 * A figure derived from `cost`. It carries the amount's two caveats in words, not only as a mark:
 * that part of it was worked out afterwards, and that some of its charges have no known price.
 */
export function Money({ cost, usd = cost.usd, format = fmtUsd }: {
  cost: CostAmount;
  /** The figure to show when it is not the amount itself, such as an average of it. */
  usd?: number | null;
  format?: (usd: number | null) => string;
}): React.JSX.Element {
  const unpriced = `${cost.unpriced} ${cost.unpriced === 1 ? "charge has" : "charges have"} no known price`;
  if (cost.usd === null) return <span className="cost-note">No known price</span>;
  return (
    <span className="cost-money">
      {cost.estimated > 0 && usd !== null && <><span aria-hidden>≈</span><span className="sr-only">Estimated </span></>}
      {format(usd)}
      {cost.unpriced > 0 && usd !== null && <><span aria-hidden>+</span><span className="sr-only"> or more: {unpriced}</span></>}
    </span>
  );
}

/** One bar, as long as its share. The number beside it says the same, so nothing depends on seeing it. */
export function ShareBar({ share }: { share: number }): React.JSX.Element {
  return (
    <span className="cost-share">
      <svg className="cost-share-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden>
        <rect className="cost-share-track" width="100" height="6" />
        <rect className="cost-share-fill" width={Math.max(0, Math.min(1, share)) * 100} height="6" />
      </svg>
      <span className="cost-share-text">{fmtShare(share)}</span>
    </span>
  );
}

/** One part of the page: its heading, and its answer in whichever state that is. */
export function CostSection<T>({ id, title, hint, controls, read, children }: {
  id: string;
  title: string;
  hint?: ReactNode;
  controls?: ReactNode;
  read: CostRead<T>;
  children: (data: T) => ReactNode;
}): React.JSX.Element {
  const { data, error, loading, retry } = read;
  return (
    <section className="cost-section" aria-labelledby={`cost-${id}`} aria-busy={loading}>
      <header className="cost-section-head">
        <h3 id={`cost-${id}`}>{title}</h3>
        {controls}
      </header>
      {hint && <p className="settings-hint">{hint}</p>}
      {error && <ReadError what={title.toLowerCase()} error={error} retry={retry} />}
      {data === null
        ? !error && <p className="cost-loading" role="status">Loading {title.toLowerCase()}…</p>
        : <div className={`cost-section-body${loading || error ? " is-stale" : ""}`}>{children(data)}</div>}
    </section>
  );
}

export function ReadError({ what, error, retry }: { what: string; error: string; retry: () => void }): React.JSX.Element {
  return (
    <div className="cost-error" role="alert">
      <span>Could not load {what}: {error}</span>
      <Tooltip label="Ask the daemon again">
        <button type="button" className="btn btn-sm" onClick={retry}>Retry</button>
      </Tooltip>
    </div>
  );
}

/** A choice of a few, all in sight. Real radios, so the arrow keys walk them. */
export function Choice<T extends string>({ legend, name, value, options, onChange }: {
  legend: string;
  name: string;
  value: T;
  options: readonly { value: T; label: string; tip: string }[];
  onChange: (value: T) => void;
}): React.JSX.Element {
  return (
    <fieldset className="sc-field sc-seg cost-choice">
      <legend className="sr-only">{legend}</legend>
      <div className="sc-seg-row">
        {options.map((option) => (
          <Tooltip key={option.value} label={option.tip}>
            <label className={`sc-seg-opt${option.value === value ? " is-on" : ""}`}>
              <input type="radio" name={name} value={option.value} checked={option.value === value} onChange={() => onChange(option.value)} />
              <span>{option.label}</span>
            </label>
          </Tooltip>
        ))}
      </div>
    </fieldset>
  );
}

/** A table that scrolls sideways inside its own box, so a narrow window never scrolls the page. */
export function CostTable({ label, head, children }: { label: string; head: readonly (string | { text: string; tip: string })[]; children: ReactNode }): React.JSX.Element {
  return (
    <div className="cost-table-scroll" role="region" aria-label={`${label} table`} tabIndex={0}>
      <table className="cost-table">
        <thead>
          <tr>
            {head.map((cell, index) => {
              const { text, tip } = typeof cell === "string" ? { text: cell, tip: null } : cell;
              return (
                <th key={text} scope="col" className={index === 0 ? undefined : "is-num"}>
                  {tip ? <Tooltip label={tip} focusable><span className="cost-th-tip">{text}</span></Tooltip> : text}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
