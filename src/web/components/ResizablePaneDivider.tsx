import { useCallback, useEffect, useRef, useState } from "react";
import { clampPaneSize, contentLimitedSize, drawnMetrics, paneBounds, spaceAbove } from "../lib/pane-size.ts";
import { Tooltip } from "./Tooltip.tsx";

interface DividerMetrics {
  size: number;
  min: number;
  max: number;
}

/**
 * A shared divider between a leading pane and the surface that follows it.
 *
 * Pointer movement and keyboard movement both write the same CSS custom property on the
 * containing split. The parent keeps ownership of its layout and default size, while this
 * component owns the interaction, bounds, and accessible value in one place.
 *
 * `orientation` is the divider's own, as `aria-orientation` names it. A `vertical` rule stands
 * between panes side by side and sizes the leading one's width. A `horizontal` rule lies between
 * stacked panes and sizes the leading one's height: that pane is a scroll box whose property is a
 * ceiling, so a drag never grows it past its content, and whatever sits above it in the
 * container comes out of the room it may take.
 */
export function ResizablePaneDivider({
  containerRef,
  leadingPaneRef,
  label,
  orientation = "vertical",
  sizeProperty,
  className,
  minLeadingSize = 140,
  minLeadingSizeProperty,
  maxLeadingSize,
  minTrailingSize = 320,
  overlay = false,
  value,
  onCommit,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  leadingPaneRef: React.RefObject<HTMLElement | null>;
  label: string;
  orientation?: "vertical" | "horizontal";
  sizeProperty: `--${string}`;
  className?: string;
  minLeadingSize?: number;
  /** A responsive CSS length on the container that overrides the numeric fallback. */
  minLeadingSizeProperty?: `--${string}`;
  /** Optional upper bound on the leading pane, in addition to the trailing floor. */
  maxLeadingSize?: number;
  minTrailingSize?: number;
  /** True when the divider overlays the existing border and occupies zero layout room. */
  overlay?: boolean;
  /** Optional persisted size (`null` = layout default). Omit for local-only state. */
  value?: number | null;
  /** Called when a drag, keyboard adjustment, or double-click reset commits a size. */
  onCommit?: (size: number | null) => void;
}): React.JSX.Element {
  const stacked = orientation === "horizontal";
  const dividerRef = useRef<HTMLDivElement>(null);
  const desiredSize = useRef<number | null>(value ?? null);
  const drag = useRef<{
    pointerId: number;
    start: number;
    startSize: number;
    moved: boolean;
    lastSize: number | null;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [metrics, setMetrics] = useState<DividerMetrics>({
    size: minLeadingSize,
    min: minLeadingSize,
    max: minLeadingSize,
  });

  const updateMetrics = useCallback((next: DividerMetrics): void => {
    setMetrics((prev) =>
      prev.size === next.size && prev.min === next.min && prev.max === next.max ? prev : next,
    );
  }, []);

  const sizeOf = useCallback((element: Element): number => {
    const rect = element.getBoundingClientRect();
    return stacked ? rect.height : rect.width;
  }, [stacked]);

  /** A stacked leading pane never draws past its content; a side-by-side one has no such limit. */
  const contentSize = useCallback((): number => {
    const leadingPane = leadingPaneRef.current;
    return stacked && leadingPane ? leadingPane.scrollHeight : Number.POSITIVE_INFINITY;
  }, [leadingPaneRef, stacked]);

  const normalMinimum = useCallback((): number => {
    const container = containerRef.current;
    if (!container || !minLeadingSizeProperty) return minLeadingSize;
    const responsive = Number.parseFloat(
      getComputedStyle(container).getPropertyValue(minLeadingSizeProperty),
    );
    return Number.isFinite(responsive) ? responsive : minLeadingSize;
  }, [containerRef, minLeadingSize, minLeadingSizeProperty]);

  const bounds = useCallback((): { min: number; max: number } => {
    const container = containerRef.current;
    const leadingPane = leadingPaneRef.current;
    return paneBounds({
      containerSize: container ? sizeOf(container) : 0,
      above: stacked && container && leadingPane
        ? spaceAbove(leadingPane.getBoundingClientRect().top, container.getBoundingClientRect().top, container.scrollTop)
        : 0,
      dividerSize: overlay || !dividerRef.current ? 0 : sizeOf(dividerRef.current),
      minTrailing: minTrailingSize,
      minimum: normalMinimum(),
      maximum: maxLeadingSize,
      stacked,
    });
  }, [containerRef, leadingPaneRef, maxLeadingSize, minTrailingSize, normalMinimum, overlay, sizeOf, stacked]);

  /** Report what the pane draws, which for a stacked pane may be less than its ceiling. */
  const reportMetrics = useCallback((size: number): void => {
    updateMetrics(drawnMetrics(size, bounds(), contentSize()));
  }, [bounds, contentSize, updateMetrics]);

  const applySize = useCallback((requested: number): number | null => {
    const container = containerRef.current;
    if (!container || sizeOf(container) <= 0) return null;
    const size = clampPaneSize(requested, bounds());
    const cssValue = `${size}px`;
    if (container.style.getPropertyValue(sizeProperty) !== cssValue) {
      container.style.setProperty(sizeProperty, cssValue);
    }
    reportMetrics(size);
    return size;
  }, [bounds, containerRef, reportMetrics, sizeOf, sizeProperty]);

  /** A pointer or key resize, as opposed to re-applying the saved size. */
  const resizeTo = useCallback((requested: number): number | null => {
    const allowed = contentLimitedSize(requested, contentSize(), bounds().min);
    return allowed === null ? null : applySize(allowed);
  }, [applySize, bounds, contentSize]);

  const measureDefault = useCallback((): void => {
    const container = containerRef.current;
    const leadingPane = leadingPaneRef.current;
    if (!container || !leadingPane || sizeOf(container) <= 0) return;
    reportMetrics(sizeOf(leadingPane));
  }, [containerRef, leadingPaneRef, reportMetrics, sizeOf]);

  const syncControlledValue = useCallback((): void => {
    if (value === undefined) return;
    desiredSize.current = value;
    const container = containerRef.current;
    if (!container) return;
    if (value === null) {
      container.style.removeProperty(sizeProperty);
      measureDefault();
    } else {
      applySize(value);
    }
  }, [applySize, containerRef, measureDefault, sizeProperty, value]);

  // Sync controlled/persisted value into the container's CSS custom property after commit
  // (when parent container refs are guaranteed attached), without clobbering an active drag.
  useEffect(() => {
    if (drag.current) return;
    syncControlledValue();
  }, [syncControlledValue]);

  useEffect(() => {
    const container = containerRef.current;
    const leadingPane = leadingPaneRef.current;
    if (!container) return;
    const measure = (): void => {
      if (desiredSize.current !== null) {
        applySize(desiredSize.current);
        return;
      }
      measureDefault();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (leadingPane) observer.observe(leadingPane);
    return () => observer.disconnect();
  }, [applySize, containerRef, leadingPaneRef, measureDefault]);

  useEffect(() => {
    const container = containerRef.current;
    return () => {
      document.body.classList.remove("is-pane-resizing", "is-pane-resizing-rows");
      container?.style.removeProperty(sizeProperty);
    };
  }, [containerRef, sizeProperty]);

  const finishDrag = useCallback((pointerId: number): void => {
    const active = drag.current;
    if (active?.pointerId !== pointerId) return;
    drag.current = null;
    setDragging(false);
    document.body.classList.remove("is-pane-resizing", "is-pane-resizing-rows");
    if (active.moved && active.lastSize !== null && active.lastSize !== active.startSize) {
      onCommit?.(active.lastSize);
    } else {
      syncControlledValue();
    }
  }, [onCommit, syncControlledValue]);

  return (
    <Tooltip label={`Drag to resize. Use ${stacked ? "Up and Down" : "Left and Right"} arrows for precise adjustments. Double-click to reset.`}>
      <div
        ref={dividerRef}
        className={`pane-divider${stacked ? " is-horizontal" : ""}${className ? ` ${className}` : ""}${dragging ? " is-dragging" : ""}`}
        role="separator"
        aria-label={label}
        aria-orientation={orientation}
        aria-valuemin={metrics.min}
        aria-valuemax={metrics.max}
        aria-valuenow={metrics.size}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          const leadingPane = leadingPaneRef.current;
          drag.current = {
            pointerId: event.pointerId,
            start: stacked ? event.clientY : event.clientX,
            startSize: Math.round(leadingPane ? sizeOf(leadingPane) : metrics.size),
            moved: false,
            lastSize: null,
          };
          setDragging(true);
          document.body.classList.add("is-pane-resizing");
          if (stacked) document.body.classList.add("is-pane-resizing-rows");
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (active?.pointerId !== event.pointerId) return;
          const delta = (stacked ? event.clientY : event.clientX) - active.start;
          if (!active.moved && Math.abs(delta) < 1) return;
          active.moved = true;
          const size = resizeTo(active.startSize + delta);
          if (size !== null && (size !== active.startSize || active.lastSize !== null)) {
            desiredSize.current = size;
            active.lastSize = size;
          }
        }}
        onPointerUp={(event) => finishDrag(event.pointerId)}
        onPointerCancel={(event) => finishDrag(event.pointerId)}
        onLostPointerCapture={(event) => finishDrag(event.pointerId)}
        onDoubleClick={() => {
          containerRef.current?.style.removeProperty(sizeProperty);
          desiredSize.current = null;
          onCommit?.(null);
          requestAnimationFrame(() => measureDefault());
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 48 : 16;
          const { min, max } = bounds();
          const leadingPane = leadingPaneRef.current;
          const currentSize = leadingPane ? Math.round(sizeOf(leadingPane)) : metrics.size;
          const next = event.key === (stacked ? "ArrowUp" : "ArrowLeft")
            ? currentSize - step
            : event.key === (stacked ? "ArrowDown" : "ArrowRight")
              ? currentSize + step
              : event.key === "Home"
                ? min
                : event.key === "End"
                  ? max
                  : null;
          if (next === null) return;
          event.preventDefault();
          event.stopPropagation();
          const size = resizeTo(next);
          if (size !== null && size !== currentSize) {
            desiredSize.current = size;
            onCommit?.(size);
          }
        }}
      />
    </Tooltip>
  );
}
