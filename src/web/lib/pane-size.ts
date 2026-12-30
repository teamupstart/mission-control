/** The arithmetic of `ResizablePaneDivider`, apart from the elements it measures. */

export interface PaneBounds {
  min: number;
  max: number;
}

/**
 * The room a stacked container has already given away ahead of its leading pane. Measured from the
 * content start, so scrolling the container does not change the answer.
 */
export function spaceAbove(paneTop: number, containerTop: number, scrollTop: number): number {
  return paneTop - containerTop + scrollTop;
}

/** The floor and ceiling a divider may give its leading pane, along the divider's axis. */
export function paneBounds({ containerSize, above, dividerSize, minTrailing, minimum, maximum, stacked }: {
  containerSize: number;
  above: number;
  /** Layout room the divider itself takes; 0 when it overlays a border. */
  dividerSize: number;
  minTrailing: number;
  minimum: number;
  maximum?: number;
  stacked: boolean;
}): PaneBounds {
  const room = Math.max(0, containerSize - above - minTrailing - dividerSize);
  // A short window still leaves a stacked pane its minimum, and the container scrolls instead.
  const available = stacked ? Math.max(room, minimum) : room;
  const max = maximum !== undefined ? Math.min(maximum, available) : available;
  return { min: Math.min(minimum, max), max };
}

export function clampPaneSize(requested: number, { min, max }: PaneBounds): number {
  return Math.round(Math.min(max, Math.max(min, requested)));
}

/**
 * What a pointer or key resize may ask for when the pane never draws past `limit`, or `null` when
 * the content already fits inside the floor, which leaves nothing to resize or to save.
 */
export function contentLimitedSize(requested: number, limit: number, min: number): number | null {
  return limit <= min ? null : Math.min(requested, limit);
}

/** The separator's accessible values: what the pane draws, which may be less than its ceiling. */
export function drawnMetrics(size: number, { min, max }: PaneBounds, limit: number): PaneBounds & { size: number } {
  return {
    size: Math.round(Math.min(size, limit)),
    min: Math.round(Math.min(min, limit)),
    max: Math.round(Math.min(max, limit)),
  };
}
