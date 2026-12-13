/** promtool fixtures for the task-launch panels, run against their exact generated expressions. */
import { launchedInRange, launchedPerDay, metricName } from './dashboards.ts';

type Samples = Record<number, number>;
const DISPATCHES = metricName('mission.dispatches');
const SESSIONS = metricName('mission.sessions.started');
const REPORTING = metricName('mission.telemetry.health.observed_at');

/** One promtool series: only the listed steps carry a sample, as a touched cumulative stream does. */
function series(name: string, labels: Record<string, string>, samples: Samples, steps: number) {
  const all = { deployment_environment_name: 'test', service_version: '1', ...labels };
  const values = Array.from({ length: steps }, (_, i) => i in samples ? String(samples[i]) : '_').join(' ');
  return { series: `${name}{${Object.entries(all).map(([k, v]) => `${k}="${v}"`).join(',')}}`, values };
}
const hours = (from: number, to: number, value: (h: number) => number = () => 1): Samples =>
  Object.fromEntries(Array.from({ length: to - from }, (_, i) => [from + i, value(from + i)]));
const query = (expr: string, installation = '.*', range = '2d') =>
  expr.replaceAll('$environment', 'test').replaceAll('$installation', installation).replaceAll('$__range', range);
const value = (n: number | null) => n === null ? [] : [{ labels: '{}', value: n }];
const day = (expr: string, at: number | string, expected: number | null, installation?: string) =>
  ({ expr: query(expr, installation), eval_time: typeof at === 'number' ? `${at}h` : at, exp_samples: value(expected) });

export function launchRuleTests() {
  const steps = 168;
  const daily = launchedPerDay.expr;
  return { rule_files: [], evaluation_interval: '1m', tests: [
    {
      name: 'distinct installations that launched a task, per UTC day and per selected range',
      interval: '1h',
      input_series: [
        // a: three launches on day 1 count once; its next launch is exactly 00:00 of day 3.
        series(DISPATCHES, { service_instance_id: 'a', outcome: 'launched' }, { 25: 1, 26: 2, 27: 3, 72: 4 }, steps),
        series(REPORTING, { service_instance_id: 'a', profile: 'user' }, hours(24, 144), steps),
        // b: a dispatcher-started session on day 1; on day 2 an upgraded binary's new stream and another session.
        series(SESSIONS, { service_instance_id: 'b', origin: 'dispatch' }, { 47: 1, 51: 2 }, steps),
        series(DISPATCHES, { service_instance_id: 'b', outcome: 'launched', service_version: '2' }, { 50: 1 }, steps),
        // c: opened Mission Control only: it reports, adopts a session and fails a dispatch.
        series(REPORTING, { service_instance_id: 'c', profile: 'user' }, hours(24, 144), steps),
        series(SESSIONS, { service_instance_id: 'c', origin: 'discovered' }, { 30: 1 }, steps),
        series(DISPATCHES, { service_instance_id: 'c', outcome: 'failed' }, { 31: 1 }, steps),
        // d: a shape change restarts its stream, so day 4's launch exports a lower total than day 1's.
        series(DISPATCHES, { service_instance_id: 'd', outcome: 'launched' }, { 30: 5, 100: 1 }, steps),
        // r: re-enabling collection restarts its stream at the same total it had on day 2.
        series(SESSIONS, { service_instance_id: 'r', origin: 'dispatch' }, { 50: 1, 110: 1 }, steps),
      ],
      promql_expr_test: [
        day(daily, 29, 3), day(daily, 24, 3), day(daily, 47, 3),
        day(daily, 29, 1, 'a'), day(daily, 29, 0, 'c'),
        day(daily, 53, 2), day(daily, 77, 1), day(daily, 72, 1),
        // Day 4: both restarted streams' launches count, whatever total they export.
        day(daily, 101, 2), day(daily, 101, 1, 'd'), day(daily, 113, 1, 'r'),
        // Day 5: installations reported, nobody launched. Day 6: nothing reported at all.
        day(daily, 125, 0), day(daily, 149, null),
        // (48h, 96h] holds a's day-3 launch and b's and r's day-2 launches.
        day(launchedInRange.expr, 96, 3), day(launchedInRange.expr, 168, 0),
        // Over (0h, 168h]: a, b, d and r launched; c only opened Mission Control.
        { expr: query(launchedInRange.expr, '.*', '7d'), eval_time: '168h', exp_samples: value(4) },
      ],
    },
    {
      // A stream gets a point only when a launch contributes (pinned in test/telemetry-task-launch-adoption.test.ts).
      name: 'a stream silent for more than 30 days, and a range longer than 30 days',
      interval: '1h',
      input_series: [
        // g launches on day 0, is silent for 35 days, reports from day 35 and launches again on day 36.
        series(DISPATCHES, { service_instance_id: 'g', outcome: 'launched' }, { 10: 1, [36 * 24 + 5]: 2 }, 38 * 24),
        series(REPORTING, { service_instance_id: 'g', profile: 'user' }, hours(35 * 24, 38 * 24), 38 * 24),
        // h launched only on day 1 and reports from day 35: inside a long range it launched nothing.
        series(DISPATCHES, { service_instance_id: 'h', outcome: 'launched' }, { 27: 1 }, 38 * 24),
        series(REPORTING, { service_instance_id: 'h', profile: 'user' }, hours(35 * 24, 38 * 24), 38 * 24),
      ],
      promql_expr_test: [
        day(daily, 35 * 24 + 12, 0), day(daily, 36 * 24 + 12, 1, 'g'), day(daily, 36 * 24 + 12, 0, 'h'), day(daily, 37 * 24 + 12, 0),
        { expr: query(launchedInRange.expr, '.*', '35d'), eval_time: `${37 * 24}h`, exp_samples: value(1) },
        // (1d04h, 36d04h]: both reported, neither launched; their launches fall either side of the range.
        { expr: query(launchedInRange.expr, '.*', '35d'), eval_time: `${36 * 24 + 4}h`, exp_samples: value(0) },
      ],
    },
    {
      name: 'a launch at 23:59 and one at 00:00 fall on their own UTC days',
      interval: '1m',
      input_series: [
        series(DISPATCHES, { service_instance_id: 'e', outcome: 'launched' }, { 1439: 1 }, 1500),
        series(DISPATCHES, { service_instance_id: 'f', outcome: 'launched' }, { 1440: 1 }, 1500),
      ],
      promql_expr_test: [
        day(daily, '30m', 1, 'e'), day(daily, '30m', null, 'f'),
        day(daily, '1470m', null, 'e'), day(daily, '1470m', 1, 'f'), day(daily, '1440m', 1, 'f'),
      ],
    },
  ] };
}
