/**
 * Whether the operator just clicked or pressed a key inside a plugin's page.
 *
 * The browser says only that a frame has focus and that something on the page was clicked in the
 * last few seconds. It never says where. Any frame can take focus by itself after a click on the
 * dashboard, and a click reaches every frame's activation state, so neither fact alone is enough.
 * All three rules must hold:
 *
 * 1. the browser reports a real click or key press in the last five seconds;
 * 2. the plugin asking is the visible frame that has focus;
 * 3. the click or key press was not in Mission Control itself. If there was one there in the last
 *    five seconds, wait until it has expired and look again: a newer one can then only have been
 *    in the plugin.
 *
 * Opening a web link uses it, and the desktop app's protected actions use the same function.
 */

/** How long the browser keeps a click or key press alive, and so how long one of ours is in the way. */
export const PLUGIN_CLICK_MS = 5_000;
/** Added to the wait, because our clock and the browser's need not agree to the millisecond. */
const MARGIN_MS = 100;
/** How long the browser may take to tell a busy dashboard about a click the plugin already has. */
const SETTLE_MS = 250;

export interface PluginClickFacts {
  /** `navigator.userActivation.isActive` in the dashboard, which a click in any of its frames sets. */
  active: boolean;
  /** The plugin's frame is the dashboard's focused element, and the dashboard's window has focus. */
  focused: boolean;
  /** The plugin's frame is on screen, not a hidden one working in the background. */
  visible: boolean;
  /** When the operator last clicked or pressed a key in Mission Control itself, or null. */
  dashboardInputAt: number | null;
  now: number;
}

export type PluginClickAnswer =
  | { answer: "yes" }
  | { answer: "no" }
  /** Look again after this many milliseconds. */
  | { answer: "wait"; ms: number };

export function pluginClick(facts: PluginClickFacts): PluginClickAnswer {
  if (!facts.active || !facts.focused || !facts.visible) return { answer: "no" };
  if (facts.dashboardInputAt === null) return { answer: "yes" };
  // A clock set back would make an old click look recent for longer than it is, never shorter.
  const age = Math.max(0, facts.now - facts.dashboardInputAt);
  const left = PLUGIN_CLICK_MS + MARGIN_MS - age;
  return left <= 0 ? { answer: "yes" } : { answer: "wait", ms: left };
}

/**
 * `pluginClick`, waited out. Each look reads the facts afresh, so a click on the dashboard during
 * the wait starts it again and one inside the plugin that has expired by then no longer counts.
 *
 * The first no is looked at again. The plugin's request and the browser's word that there was a
 * click arrive separately, and on a busy computer the request can come first. This accepts nothing
 * new: all the rules must still hold in one look, and a page could as well have asked twice.
 */
export async function awaitPluginClick(
  read: () => PluginClickFacts,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  looks = 3,
): Promise<boolean> {
  let settled = false;
  for (let look = 0; look < looks; look++) {
    const found = pluginClick(read());
    if (found.answer === "yes") return true;
    if (found.answer === "no") {
      if (settled) return false;
      settled = true;
    }
    await sleep(found.answer === "wait" ? found.ms : SETTLE_MS);
  }
  return false;
}
