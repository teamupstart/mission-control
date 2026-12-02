import type { ClientModule, ClientSurface } from "claude-code";

/**
 * The daemon's dot in the banner, a surface module: it animates on the surface's own frame clock,
 * so the pulse costs no `ui.render` and no daemon request. The hooks module hands it `{ health }`
 * and nothing else.
 *
 * Healthy breathes green, degraded amber, unreachable red; connecting is a still gray ring. The dot
 * rests on one frame while the window is unfocused and is drawn still when the person asked for
 * less motion.
 *
 * Self-contained on purpose: the engine loads this file by itself, beside the bundled hooks module,
 * so the colors are repeated here rather than imported from `banner.ts`.
 */

type Health = "connecting" | "healthy" | "degraded" | "unreachable";
/** A `type`, not an `interface`: surface module props must be JSON data, and only a type alias is assignable to `JsonValue`. */
type DotProps = { health: Health };

const BASE: Record<Exclude<Health, "connecting">, string> = {
  healthy: "#35c08a",
  degraded: "#f6a733",
  unreachable: "#e5484d",
};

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

const BREATH = Object.fromEntries(
  Object.entries(BASE).map(([health, hex]) => [health, BREATH_CURVE.map((f) => shade(hex, f))]),
) as Record<keyof typeof BASE, string[]>;

/**
 * The latest props of each instance. The timer starts once, with the first call's closure, so it
 * reads the health from here instead of from a captured value.
 */
const latest = new WeakMap<ClientSurface<number>, DotProps>();

/**
 * Instances whose timer is running. Not `state === undefined`: a dot that starts out still never
 * sets state, and would start another timer on every call.
 */
const ticking = new WeakSet<ClientSurface<number>>();

const DaemonDot: ClientModule<DotProps, number> = (props, surface) => {
  latest.set(surface, props);
  const { Text } = surface.elements;

  if (!ticking.has(surface)) {
    ticking.add(surface);
    surface.every(FRAME_MS, () => {
      const breathes = latest.get(surface)?.health !== "connecting";
      // Leave the frame as it is when nobody is looking or nothing should move.
      if (!breathes || !surface.isWindowFocused || surface.isMotionReduced) return;
      surface.setState(((surface.state ?? 0) + 1) % BREATH_CURVE.length);
    });
  }

  if (props.health === "connecting") return Text({ color: "inactive", children: "○" });
  const color = surface.isMotionReduced ? BASE[props.health] : BREATH[props.health][(surface.state ?? 0) % BREATH_CURVE.length];
  return Text({ color, children: "●" });
};

export default DaemonDot;
