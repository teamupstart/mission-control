import type { CSSProperties } from "react";
import {
  WORK_STREAM_COLOR_IDS,
  WORK_STREAM_PALETTE,
  isWorkStreamColor,
  workStreamColorLabel,
  type WorkStreamColor,
  type WorkStreamColorId,
} from "@shared/work-stream.ts";

export interface WorkStreamPaletteOption {
  id: WorkStreamColorId;
  color: WorkStreamColor;
  name: string;
}

export const WORK_STREAM_PALETTE_OPTIONS: readonly WorkStreamPaletteOption[] = WORK_STREAM_PALETTE.map(
  ({ id, color, name }) => ({ id, color, name }),
);

export function workStreamColorName(color: WorkStreamColor): string {
  return workStreamColorLabel(color);
}

/**
 * Resolve a persisted work stream hex to its theme-adaptive CSS custom property
 * (`var(--ws-color-<id>, <hex>)`), leaving CSS token fallbacks (such as `var(--attention)`)
 * untouched. Light skins override `--ws-color-*` so every swatch clears 3:1 contrast on light
 * surfaces while keeping stored hex values unchanged.
 */
export function workStreamColorCss(color: string): string {
  if (isWorkStreamColor(color)) {
    return `var(--ws-color-${WORK_STREAM_COLOR_IDS[color]}, ${color})`;
  }
  return color;
}

export function workStreamAccentStyle(color: string): CSSProperties {
  return { "--ws-c": workStreamColorCss(color) } as CSSProperties;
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
        "--ws-c": workStreamColorCss(color),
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
        ...(color ? { "--ws-c": workStreamColorCss(color) } : {}),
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
