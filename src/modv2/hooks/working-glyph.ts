import type { ClientModule, ClientSurface } from "claude-code";

/**
 * The glyph of an agent that is working right now, a surface module: it turns through Claude Code's
 * own working spinner on the surface's frame clock, so the motion costs no `ui.render` and no daemon
 * request. It takes no props; every state that is not work in progress is a still glyph the pane
 * draws itself.
 *
 * The glyph rests on `✻` while the window is unfocused and is drawn still when the person asked for
 * less motion. A surface that cannot run a module draws that same `✻` as text (`inbox-draw.ts`), so
 * the meaning reads on a monochrome terminal and without motion.
 *
 * Self-contained on purpose: the engine loads this file by itself, beside the bundled hooks module,
 * so the rest frame is repeated here rather than imported from `inbox-card.ts`. The colour is the
 * pane's `running` role, the theme's `claude` key.
 */

/** Claude Code's working spinner, out and back, so the turn never jumps. */
const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"] as const;
const REST = "✻";
const FRAME_MS = 160;

/** Instances whose timer is running, as in `pulse-dot.ts`. */
const ticking = new WeakSet<ClientSurface<number>>();

const WorkingGlyph: ClientModule<Record<string, never>, number> = (_props, surface) => {
  if (!ticking.has(surface)) {
    ticking.add(surface);
    surface.every(FRAME_MS, () => {
      if (!surface.isWindowFocused || surface.isMotionReduced) return;
      surface.setState(((surface.state ?? 0) + 1) % FRAMES.length);
    });
  }
  const glyph = surface.isMotionReduced || !surface.isWindowFocused ? REST : FRAMES[(surface.state ?? 0) % FRAMES.length];
  return surface.elements.Text({ color: "claude", children: glyph });
};

export default WorkingGlyph;
