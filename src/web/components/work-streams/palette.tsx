import type { CSSProperties } from "react";
import { WORK_STREAM_COLORS, type WorkStreamColor } from "@shared/work-stream.ts";

export interface WorkStreamPaletteOption {
  color: WorkStreamColor;
  name: string;
}

const PALETTE_NAMES: Record<WorkStreamColor, string> = {
  "#e0714a": "Coral",
  "#b9c33a": "Lime",
  "#19b3b8": "Cyan",
  "#7b7ef0": "Indigo",
  "#cc66e0": "Orchid",
  "#ee6392": "Rose",
};

export const WORK_STREAM_PALETTE_OPTIONS: readonly WorkStreamPaletteOption[] = WORK_STREAM_COLORS.map(
  (color) => ({ color, name: PALETTE_NAMES[color] }),
);

export function workStreamColorName(color: WorkStreamColor): string {
  return PALETTE_NAMES[color] ?? color;
}

export function workStreamAccentStyle(color: string): CSSProperties {
  return { "--ws-c": color } as CSSProperties;
}

/** Rotated square swatch representing a named work stream. */
export function WorkStreamDiamond({
  color,
  size = 7,
  className = "",
}: {
  color: string;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`ws-diamond${className ? ` ${className}` : ""}`}
      style={{
        "--ws-c": color,
        width: `${size}px`,
        height: `${size}px`,
      } as CSSProperties}
      aria-hidden="true"
    />
  );
}

/** Hollow ring representing Default or an archived work stream. */
export function WorkStreamRing({
  size = 8,
  color,
  className = "",
}: {
  size?: number;
  color?: string;
  className?: string;
}) {
  return (
    <span
      className={`ws-ring${className ? ` ${className}` : ""}`}
      style={{
        ...(color ? { "--ws-c": color, borderColor: color } : {}),
        width: `${size}px`,
        height: `${size}px`,
      } as CSSProperties}
      aria-hidden="true"
    />
  );
}

/**
 * View 03 Option B neutral hairline tag for session cards and backlog/hibernated footers.
 * Only the 6px dot carries the stream colour; the pill border and background stay neutral.
 */
export function WorkStreamTag({
  name,
  color,
  className = "",
}: {
  name: string;
  color: string;
  className?: string;
}) {
  return (
    <span
      className={`ws-tag${className ? ` ${className}` : ""}`}
      style={workStreamAccentStyle(color)}
    >
      <span className="ws-dot" aria-hidden="true" />
      <span className="ws-tag-name">{name}</span>
    </span>
  );
}
