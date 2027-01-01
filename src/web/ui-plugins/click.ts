import { awaitPluginClick, type PluginClickFacts } from "@shared/ui-plugin-click.ts";

/**
 * The dashboard's half of the click rule in `@shared/ui-plugin-click.ts`: it remembers when the
 * operator last clicked or pressed a key in Mission Control itself. Input inside a plugin's frame
 * never reaches these listeners, which is exactly what tells the two apart.
 */

const INPUTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "touchend", "keydown", "keyup"];
/** While nothing is listening, any input may have been the dashboard's, so none counts as a plugin's. */
const UNKNOWN = Number.POSITIVE_INFINITY;
let dashboardInputAt = UNKNOWN;
const note = (event: Event): void => { if (event.isTrusted) dashboardInputAt = Date.now(); };

/**
 * Listen from when the dashboard opens, not from when a frame does: the click that opened the page
 * is one to remember. In an effect and not as this file loads, where an error would stop the whole
 * dashboard from starting.
 */
export function watchDashboardInput(): () => void {
  dashboardInputAt = Date.now();
  // On capture, so nothing in the dashboard can hide its own click by stopping the event.
  for (const type of INPUTS) window.addEventListener(type, note, { capture: true, passive: true });
  return () => {
    for (const type of INPUTS) window.removeEventListener(type, note, { capture: true });
    dashboardInputAt = UNKNOWN;
  };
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
