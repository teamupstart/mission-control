import { useEffect, useRef, useState } from "react";
import { COST_PART_LABELS, type CostOverview, type CostTrendPoint, type PrCostPart } from "@shared/cost-query.ts";
import { fmtBucket } from "../../lib/cost-view.ts";
import { fmtUsd } from "../../lib/format.ts";
import { Tooltip } from "../Tooltip.tsx";
import { CostTable } from "./bits.tsx";

const HEIGHT = 168, TOP = 10, BOTTOM = 22, LEFT = 46;
const PLOT = HEIGHT - TOP - BOTTOM;
const MAX_BAR = 24, GAP = 2;
/** Drawn at this width until the page has been measured, and in tests. */
const DEFAULT_WIDTH = 720;

/** A round number at or above `value`, in thirds a person can read off. */
export function axisTop(value: number): number {
  if (value <= 0) return 3;
  const unit = 10 ** Math.floor(Math.log10(value / 3));
  return [1, 2, 2.5, 5, 10].map((step) => step * unit * 3).find((top) => top >= value)!;
}

function total(point: CostTrendPoint, parts: readonly PrCostPart[]): number {
  return parts.reduce((sum, part) => sum + point.parts[part], 0);
}

/** Cost per merged pull request, by the week or month it merged, stacked by part. */
export function CostTrend({ trend, parts }: { trend: CostOverview["trend"]; parts: readonly PrCostPart[] }): React.JSX.Element | null {
  const { unit, points } = trend;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [asTable, setAsTable] = useState(false);
  const [current, setCurrent] = useState(points.length - 1);
  useEffect(() => {
    if (!box.current || asTable) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry!.contentRect.width)));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [asTable]);
  if (points.length === 0) return null;

  const top = axisTop(Math.max(...points.map((point) => total(point, parts))));
  const slot = (width - LEFT) / points.length, bar = Math.max(1, Math.min(MAX_BAR, slot - GAP));
  const y = (usd: number) => TOP + PLOT - (usd / top) * PLOT;
  const every = Math.ceil(points.length / Math.max(1, Math.floor((width - LEFT) / 58)));
  const focused = Math.min(Math.max(0, current), points.length - 1);
  const move = (event: React.KeyboardEvent): void => {
    const next = { ArrowLeft: focused - 1, ArrowRight: focused + 1, Home: 0, End: points.length - 1 }[event.key];
    if (next === undefined || next < 0 || next >= points.length) return;
    event.preventDefault();
    setCurrent(next);
    box.current?.querySelectorAll<SVGGElement>("[data-point]")[next]?.focus();
  };

  return (
    <figure className="cost-trend">
      <figcaption>
        <span>By the {unit} it merged</span>
        <span className="cost-legend">
          {parts.map((part) => <span key={part}><i className={`cost-swatch is-${part}`} aria-hidden />{COST_PART_LABELS[part]}</span>)}
        </span>
        <Tooltip label={asTable ? "Draw the same figures as bars" : "List the same figures"}>
          <button type="button" className="btn btn-sm btn-ghost" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>Table</button>
        </Tooltip>
      </figcaption>
      {asTable ? (
        <CostTable label={`Cost per merged pull request by ${unit}`} head={[unit === "week" ? "Week of" : "Month", "Merged", "Per pull request", ...parts.map((part) => COST_PART_LABELS[part])]}>
          {points.toReversed().map((point) => (
            <tr key={point.start}>
              <th scope="row">{fmtBucket(point.start, unit)}</th>
              <td className="is-num">{point.merged}</td>
              <td className="is-num">{point.merged ? fmtUsd(total(point, parts)) : "-"}</td>
              {parts.map((part) => <td key={part} className="is-num">{point.merged ? fmtUsd(point.parts[part]) : "-"}</td>)}
            </tr>
          ))}
        </CostTable>
      ) : (
        <div ref={box} className="cost-plot">
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the arrow keys are delegated from the focusable bars inside; the labelled group must keep its role. */}
          <svg width={width} height={HEIGHT} role="group" aria-label={`Cost per merged pull request, by ${unit}. Use the arrow keys to move between bars.`} onKeyDown={move}>
            {[0, 1, 2, 3].map((step) => (
              <g key={step} aria-hidden>
                <line className="cost-grid" x1={LEFT} x2={width} y1={y((top * step) / 3)} y2={y((top * step) / 3)} />
                <text className="cost-axis" x={LEFT - 8} y={y((top * step) / 3) + 3.5} textAnchor="end">{axisLabel((top * step) / 3)}</text>
              </g>
            ))}
            {points.map((point, index) => (
              <Tooltip key={point.start} label={describe(point, parts, unit)}>
                <g data-point role="img" aria-label={fmtBucket(point.start, unit)} tabIndex={index === focused ? 0 : -1} onFocus={() => setCurrent(index)} className="cost-column">
                  <rect className="cost-column-hit" x={LEFT + index * slot} y={TOP} width={slot} height={PLOT} />
                  <Stack x={LEFT + index * slot + (slot - bar) / 2} width={bar} point={point} parts={parts} y={y} />
                </g>
              </Tooltip>
            ))}
            {points.map((point, index) => index % every === 0 && (
              <text key={point.start} className="cost-axis" x={LEFT + index * slot + slot / 2} y={HEIGHT - 6} textAnchor="middle" aria-hidden>{fmtBucket(point.start, unit)}</text>
            ))}
          </svg>
        </div>
      )}
    </figure>
  );
}

function axisLabel(usd: number): string {
  if (usd >= 1000) return `$${+(usd / 1000).toFixed(1)}k`;
  return `$${Number.isInteger(usd) ? usd : usd.toFixed(usd < 0.1 ? 3 : 2)}`;
}

/** One bar's parts from the baseline up, with a gap between them and a rounded top. */
function Stack({ x, width, point, parts, y }: {
  x: number; width: number; point: CostTrendPoint; parts: readonly PrCostPart[]; y: (usd: number) => number;
}): React.JSX.Element {
  let base = 0;
  const drawn = parts.filter((part) => point.parts[part] > 0);
  return (
    <>
      {drawn.map((part, index) => {
        const from = y(base), to = y(base += point.parts[part]);
        const last = index === drawn.length - 1, height = Math.max(0.5, from - to - (last ? 0 : Math.min(GAP, (from - to) / 2)));
        const radius = last ? Math.min(4, width / 2, height) : 0, start = from - height;
        return <path key={part} className={`cost-fill is-${part}`} d={`M${x} ${from}V${start + radius}Q${x} ${start} ${x + radius} ${start}H${x + width - radius}Q${x + width} ${start} ${x + width} ${start + radius}V${from}Z`} />;
      })}
    </>
  );
}

function describe(point: CostTrendPoint, parts: readonly PrCostPart[], unit: "week" | "month") {
  const when = unit === "week" ? `Week of ${fmtBucket(point.start, unit)}` : fmtBucket(point.start, unit);
  if (point.merged === 0) return `${when}: no pull request merged`;
  const merged = `${point.merged} merged`, sum = fmtUsd(total(point, parts));
  return {
    description: `${when}: ${sum} per pull request, ${merged}. ${parts.map((part) => `${COST_PART_LABELS[part]} ${fmtUsd(point.parts[part])}`).join(", ")}`,
    content: (
      <span className="cost-tip">
        <strong>{sum} per pull request</strong>
        <span>{when}, {merged}</span>
        {parts.map((part) => (
          <span key={part} className="cost-tip-row"><i className={`cost-swatch is-${part}`} />{COST_PART_LABELS[part]}<b>{fmtUsd(point.parts[part])}</b></span>
        ))}
      </span>
    ),
  };
}
