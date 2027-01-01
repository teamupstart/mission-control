import { awaitPluginClick, type PluginClickFacts } from "@shared/ui-plugin-click.ts";

/**
 * The dashboard's half of the click rule in `@shared/ui-plugin-click.ts`: it remembers when the
 * operator last clicked or pressed a key in Mission Control itself. Input inside a plugin's frame
 * never reaches these listeners, which is exactly what tells the two apart.
 */

let dashboardInputAt: number | null = null;
const note = (event: Event): void => { if (event.isTrusted) dashboardInputAt = Date.now(); };
// On capture, so nothing in the dashboard can hide its own click by stopping the event.
if (typeof window !== "undefined") {
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "touchend", "keydown", "keyup"]) {
    window.addEventListener(type, note, { capture: true, passive: true });
  }
}

const facts = (frame: HTMLIFrameElement): PluginClickFacts => ({
  // A browser without this cannot say there was a click, so there was none.
  active: navigator.userActivation?.isActive ?? false,
  focused: document.hasFocus() && document.activeElement === frame,
  visible: document.visibilityState === "visible" && frame.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  dashboardInputAt,
  now: Date.now(),
});

/** Whether the operator just clicked or pressed a key in this frame. May take five seconds to say. */
export const clickedInFrame = (frame: HTMLIFrameElement): Promise<boolean> => awaitPluginClick(() => facts(frame));

/**
 * Whether a key the page passed on can be the operator's. The page could make one up, so its frame
 * must have focus and the browser must have seen real input. Escape alone never counts as input.
 */
export function keyCanBeReal(frame: HTMLIFrameElement, key: string): boolean {
  const { active, focused, visible } = facts(frame);
  return focused && visible && (active || key === "Escape");
}
