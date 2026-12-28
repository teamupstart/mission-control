import { useCallback, useEffect, useRef, useState } from "react";
import { Tooltip } from "./Tooltip.tsx";

interface DividerMetrics {
  width: number;
  min: number;
  max: number;
}

/**
 * A shared vertical divider for list-and-reader surfaces.
 *
 * Pointer movement and keyboard movement both write the same CSS custom property on the
 * containing split. The parent keeps ownership of its layout and default width, while this
 * component owns the interaction, bounds, and accessible value in one place.
 */
export function ResizablePaneDivider({
  containerRef,
  leadingPaneRef,
  label,
  widthProperty,
  className,
  minLeadingWidth = 140,
  minLeadingWidthProperty,
  maxLeadingWidth,
  minTrailingWidth = 320,
  overlay = false,
  value,
  onCommit,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  leadingPaneRef: React.RefObject<HTMLElement | null>;
  label: string;
  widthProperty: `--${string}`;
  className?: string;
  minLeadingWidth?: number;
  /** A responsive CSS length on the container that overrides the numeric fallback. */
  minLeadingWidthProperty?: `--${string}`;
  /** Optional upper bound on the leading pane width, in addition to the trailing floor. */
  maxLeadingWidth?: number;
  minTrailingWidth?: number;
  /** True when the divider overlays the existing border and occupies zero layout width. */
  overlay?: boolean;
  /** Optional persisted width (`null` = layout default). Omit for local-only state. */
  value?: number | null;
  /** Called when a drag, keyboard adjustment, or double-click reset commits a width. */
  onCommit?: (width: number | null) => void;
}): React.JSX.Element {
  const dividerRef = useRef<HTMLDivElement>(null);
  const desiredWidth = useRef<number | null>(value ?? null);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    moved: boolean;
    lastWidth: number | null;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [metrics, setMetrics] = useState<DividerMetrics>({
    width: minLeadingWidth,
    min: minLeadingWidth,
    max: minLeadingWidth,
  });

  const updateMetrics = useCallback((next: DividerMetrics): void => {
    setMetrics((prev) =>
      prev.width === next.width && prev.min === next.min && prev.max === next.max ? prev : next,
    );
  }, []);

  const normalMinimum = useCallback((): number => {
    const container = containerRef.current;
    if (!container || !minLeadingWidthProperty) return minLeadingWidth;
    const responsive = Number.parseFloat(
      getComputedStyle(container).getPropertyValue(minLeadingWidthProperty),
    );
    return Number.isFinite(responsive) ? responsive : minLeadingWidth;
  }, [containerRef, minLeadingWidth, minLeadingWidthProperty]);

  const bounds = useCallback((): { min: number; max: number } => {
    const containerWidth = containerRef.current?.getBoundingClientRect().width ?? 0;
    const dividerFootprint = overlay ? 0 : (dividerRef.current?.getBoundingClientRect().width ?? 0);
    const availableMax = Math.max(0, containerWidth - minTrailingWidth - dividerFootprint);
    const max = maxLeadingWidth !== undefined ? Math.min(maxLeadingWidth, availableMax) : availableMax;
    return { min: Math.min(normalMinimum(), max), max };
  }, [containerRef, maxLeadingWidth, minTrailingWidth, normalMinimum, overlay]);

  const applyWidth = useCallback((requested: number): number | null => {
    const container = containerRef.current;
    if (!container || container.getBoundingClientRect().width <= 0) return null;
    const { min, max } = bounds();
    const width = Math.round(Math.min(max, Math.max(min, requested)));
    const cssValue = `${width}px`;
    if (container.style.getPropertyValue(widthProperty) !== cssValue) {
      container.style.setProperty(widthProperty, cssValue);
    }
    updateMetrics({ width, min: Math.round(min), max: Math.round(max) });
    return width;
  }, [bounds, containerRef, updateMetrics, widthProperty]);

  const measureDefault = useCallback((): void => {
    const container = containerRef.current;
    const leadingPane = leadingPaneRef.current;
    if (!container || !leadingPane || container.getBoundingClientRect().width <= 0) return;
    const { min, max } = bounds();
    updateMetrics({
      width: Math.round(leadingPane.getBoundingClientRect().width),
      min: Math.round(min),
      max: Math.round(max),
    });
  }, [bounds, containerRef, leadingPaneRef, updateMetrics]);

  const syncControlledValue = useCallback((): void => {
    if (value === undefined) return;
    desiredWidth.current = value;
    const container = containerRef.current;
    if (!container) return;
    if (value === null) {
      container.style.removeProperty(widthProperty);
      measureDefault();
    } else {
      applyWidth(value);
    }
  }, [applyWidth, containerRef, measureDefault, value, widthProperty]);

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
      if (desiredWidth.current !== null) {
        applyWidth(desiredWidth.current);
        return;
      }
      measureDefault();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (leadingPane) observer.observe(leadingPane);
    return () => observer.disconnect();
  }, [applyWidth, containerRef, leadingPaneRef, measureDefault]);

  useEffect(() => {
    const container = containerRef.current;
    return () => {
      document.body.classList.remove("is-pane-resizing");
      container?.style.removeProperty(widthProperty);
    };
  }, [containerRef, widthProperty]);

  const finishDrag = useCallback((pointerId: number): void => {
    const active = drag.current;
    if (active?.pointerId !== pointerId) return;
    drag.current = null;
    setDragging(false);
    document.body.classList.remove("is-pane-resizing");
    if (active.moved && active.lastWidth !== null && active.lastWidth !== active.startWidth) {
      onCommit?.(active.lastWidth);
    } else {
      syncControlledValue();
    }
  }, [onCommit, syncControlledValue]);

  return (
    <Tooltip label="Drag to resize. Use Left and Right arrows for precise adjustments. Double-click to reset.">
      <div
        ref={dividerRef}
        className={`pane-divider${className ? ` ${className}` : ""}${dragging ? " is-dragging" : ""}`}
        role="separator"
        aria-label={label}
        aria-orientation="vertical"
        aria-valuemin={metrics.min}
        aria-valuemax={metrics.max}
        aria-valuenow={metrics.width}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: Math.round(leadingPaneRef.current?.getBoundingClientRect().width ?? metrics.width),
            moved: false,
            lastWidth: null,
          };
          setDragging(true);
          document.body.classList.add("is-pane-resizing");
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (active?.pointerId !== event.pointerId) return;
          const delta = event.clientX - active.startX;
          if (!active.moved && Math.abs(delta) < 1) return;
          active.moved = true;
          const width = applyWidth(active.startWidth + delta);
          if (width !== null && (width !== active.startWidth || active.lastWidth !== null)) {
            desiredWidth.current = width;
            active.lastWidth = width;
          }
        }}
        onPointerUp={(event) => finishDrag(event.pointerId)}
        onPointerCancel={(event) => finishDrag(event.pointerId)}
        onLostPointerCapture={(event) => finishDrag(event.pointerId)}
        onDoubleClick={() => {
          containerRef.current?.style.removeProperty(widthProperty);
          desiredWidth.current = null;
          onCommit?.(null);
          requestAnimationFrame(() => measureDefault());
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 48 : 16;
          const { min, max } = bounds();
          const currentWidth = leadingPaneRef.current
            ? Math.round(leadingPaneRef.current.getBoundingClientRect().width)
            : metrics.width;
          const next = event.key === "ArrowLeft"
            ? currentWidth - step
            : event.key === "ArrowRight"
              ? currentWidth + step
              : event.key === "Home"
                ? min
                : event.key === "End"
                  ? max
                  : null;
          if (next === null) return;
          event.preventDefault();
          event.stopPropagation();
          const width = applyWidth(next);
          if (width !== null && width !== currentWidth) {
            desiredWidth.current = width;
            onCommit?.(width);
          }
        }}
      />
    </Tooltip>
  );
}
