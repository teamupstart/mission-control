/** Two synthetic installations launching tasks over five past UTC days, each in its own process. */
import { execFileSync } from "node:child_process";

export const DAY = 86_400_000;
export interface TaskLaunchFixture {
  installations: { a: string; b: string };
  /** Today's UTC midnight. */
  today: number;
  /** Distinct installations that launched a task, by UTC midnight. */
  expected: Map<number, number>;
  /** Each installation alone: 1 launched, 0 reported only; days it did not run are absent. */
  each: { a: Map<number, number>; b: Map<number, number> };
}

export function launchFromTwoInstallations(otlp: string): TaskLaunchFixture {
  const today = Math.floor(Date.now() / DAY) * DAY;
  const at = (days: number) => today - days * DAY;
  // a: three launches one day, an open-only day, a launch at 23:01, one at 00:01.
  // b: one launch, two launches, an open-only day, one launch.
  const plans = {
    a: [{ day: at(5), launches: 3, hour: 9 }, { day: at(4), launches: 0, hour: 10 }, { day: at(3), launches: 1, hour: 23 }, { day: at(1), launches: 1, hour: 0 }],
    b: [{ day: at(5), launches: 1, hour: 14 }, { day: at(3), launches: 2, hour: 3 }, { day: at(2), launches: 0, hour: 12 }, { day: at(1), launches: 1, hour: 20 }],
  };
  const installations = { a: "", b: "" };
  for (const name of ["a", "b"] as const) {
    const output = execFileSync(process.execPath, ["--import", "./test/setup-state.mjs", "--import", "tsx",
      "test/helpers/task-launch-workload.ts", otlp, JSON.stringify(plans[name])], { encoding: "utf8", timeout: 120_000 });
    const result = JSON.parse(output.trim().split("\n").at(-1)!) as { installation: string; delivered: number };
    if (!result.delivered) throw new Error(`installation ${name} delivered nothing`);
    installations[name] = result.installation;
  }
  const alone = (plan: Array<{ day: number; launches: number }>) => new Map(plan.map(({ day, launches }) => [day, Math.min(launches, 1)]));
  return { installations, today, expected: new Map([[at(5), 2], [at(4), 0], [at(3), 2], [at(2), 0], [at(1), 2]]),
    each: { a: alone(plans.a), b: alone(plans.b) } };
}
