import { useEffect, useRef, type RefObject } from "react";

/**
 * Keep keyboard focus out from under a card's sticky dock. A control beneath the dock is inside the
 * scrollport, so the browser would leave it there: this publishes the dock's height on the card as
 * `--dock-height`, which the card's controls take as their bottom scroll margin.
 */
export function useDockClearance<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const dock = ref.current;
    const card = dock?.parentElement;
    if (!dock || !card || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const height = getComputedStyle(dock).position === "sticky" ? dock.offsetHeight : 0;
      card.style.setProperty("--dock-height", `${height}px`);
    });
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  return ref;
}
