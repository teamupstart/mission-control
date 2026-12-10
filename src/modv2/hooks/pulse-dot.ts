import type { ClientModule, ClientSurface } from "claude-code";

/**
 * The green dot of a service that is well (the daemon answering, Foreman running), a surface
 * module: it breathes on the surface's own frame clock, so the pulse costs no `ui.render` and no
 * daemon request. It takes no props; any other state is a still dot the banner draws itself.
 *
 * The dot rests on one frame while the window is unfocused and is drawn still when the person asked
 * for less motion.
 *
 * Self-contained on purpose: the engine loads this file by itself, beside the bundled hooks module,
 * so the color is repeated here rather than imported from `banner.ts`.
 */

const GREEN = "#35c08a";

/** One breath, dim to bright and back: brightness factors, above 1 mixing toward white. */
const BREATH_CURVE = [0.5, 0.6, 0.72, 0.86, 1, 1.18, 1, 0.86, 0.72, 0.6] as const;
/** Ten frames at 200ms is a 2s breath. */
const FRAME_MS = 200;

function shade(hex: string, factor: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) => {
    const c = (n >> shift) & 0xff;
    const v = factor <= 1 ? c * factor : c + (255 - c) * (factor - 1);
    return Math.round(v).toString(16).padStart(2, "0");
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

const BREATH = BREATH_CURVE.map((factor) => shade(GREEN, factor));

/**
 * Instances whose timer is running. Not `state === undefined`: a dot that starts out still never
 * sets state, and would start another timer on every call.
 */
const ticking = new WeakSet<ClientSurface<number>>();

const PulseDot: ClientModule<Record<string, never>, number> = (_props, surface) => {
  if (!ticking.has(surface)) {
    ticking.add(surface);
    surface.every(FRAME_MS, () => {
      // Leave the frame as it is when nobody is looking or nothing should move.
      if (!surface.isWindowFocused || surface.isMotionReduced) return;
      surface.setState(((surface.state ?? 0) + 1) % BREATH_CURVE.length);
    });
  }
  const color = surface.isMotionReduced ? GREEN : BREATH[(surface.state ?? 0) % BREATH_CURVE.length];
  return surface.elements.Text({ color, children: "●" });
};

export default PulseDot;
