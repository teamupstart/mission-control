/**
 * One synthetic installation in its own process and state home, launching tasks on chosen UTC
 * days through the real dispatch owner, projection and delivery. Prints its installation id.
 *
 *   node --import ./test/setup-state.mjs --import tsx test/helpers/task-launch-workload.ts <otlp> <plan-json>
 */
import { tempDir } from "../temp-root.mjs";

const [endpoint, planJson] = process.argv.slice(2);
if (!endpoint || !planJson) throw new Error("usage: <otlp endpoint> <plan json>");
// Inside this process's own temp root, removed when it exits. Set before any state import.
process.env.MISSION_HOME = tempDir("mission-task-launch-");
process.env.MISSION_TELEMETRY_ENVIRONMENT = "test";

/** Each day is a UTC midnight; `launches` dispatches launch a minute apart from `hour`. */
type PlanDay = { day: number; launches: number; hour: number };
const plan = JSON.parse(planJson) as PlanDay[];
const { closeDb } = await import("../../src/server/db.ts");
const { registerBuiltinTelemetry } = await import("../../src/server/telemetry/service.ts");
const { setTelemetryConfig } = await import("../../src/server/telemetry/config.ts");
const { resourceAttributes } = await import("../../src/server/telemetry/capture.ts");
const { captureTelemetryHealth } = await import("../../src/server/telemetry/health.ts");
const { runProjectionPass } = await import("../../src/server/telemetry/projection.ts");
const { runDeliveryPass } = await import("../../src/server/telemetry/delivery.ts");
const { observeDispatchFinished } = await import("../../src/server/telemetry/sessions.ts");

const HOUR = 3_600_000;
const realNow = Date.now;
let clock = plan[0]!.day - HOUR;
Date.now = () => clock;
let delivered = 0;
async function settle() {
  runProjectionPass(clock);
  for (let i = 0; i < 20; i++) {
    const pass = await runDeliveryPass({ now: () => clock });
    delivered += pass.accepted;
    if (!pass.sent) break;
  }
}
try {
  registerBuiltinTelemetry();
  if (!setTelemetryConfig({ enabled: true, user: { enabled: true, endpoint } }, clock).ok) throw new Error("opt-in refused");
  for (const { day, launches, hour } of plan) {
    clock = day + hour * HOUR;
    // A running installation reports health whether or not it launches anything.
    captureTelemetryHealth(clock);
    for (let i = 0; i < launches; i++) {
      clock += 60_000;
      observeDispatchFinished({ taskId: `synthetic-${day}-${i}`, agent: "claude", runtime: "sdk", taskKind: "ship",
        resolvedModel: null, resolvedEffort: null, resolutionSource: "task", repoCount: 1, outcome: "launched", now: clock });
      // The daemon projects within seconds of each launch.
      clock += 1_000;
      await settle();
    }
    await settle();
  }
  process.stdout.write(`${JSON.stringify({ installation: resourceAttributes()["service.instance.id"], delivered })}\n`);
} finally {
  Date.now = realNow;
  closeDb();
}
