/**
 * The two facts Phase 1 actually captures, and the source registration that owns them.
 *
 * Both are diagnostics about the telemetry facility and the daemon itself. That is the point:
 * the walking slice has to prove journal, projection, outbox, exporter, receiver, backend and
 * dashboard with a real fact, and the honest way to do that before any source phase has landed
 * is to observe something the daemon genuinely knows about itself - not to inject a fixture
 * into the pipeline and call the pipeline proven.
 */
import {
  SYSTEM_ACTOR,
  type TelemetryCaptureResult,
  type TelemetryProbeResult,
  type TelemetryProfileId,
} from "@shared/telemetry.ts";
import type { ScheduledReconcile } from "../storage-ledger-store.ts";
import { STORAGE_RECONCILED_EVENT, DAEMON_LOOP_STALL_EVENT, DAEMON_STARTED_EVENT, TELEMETRY_PROBE_EVENT } from "@shared/telemetry-catalog.ts";
import { exportShape } from "@shared/telemetry-export-shapes.ts";
import { TELEMETRY_SCOPE } from "./projection.ts";
import { captureTelemetry, resourceAttributes } from "./capture.ts";
import { getTelemetryConfig, profileIsExporting, profileSalt, telemetryIdentity } from "./config.ts";
import { newSpanId } from "./identity.ts";
import { registerTelemetrySource } from "./registration.ts";
import { scopedTraceId } from "./projection.ts";
import { send, type DeliveryDeps } from "./delivery.ts";
import { serializeMetrics } from "./otlp.ts";
import { signalUrl } from "./endpoint.ts";

/**
 * A stable identity for THIS boot.
 *
 * Derived from the installation pseudonym and this process's start time, so the same boot
 * capturing twice deduplicates and two boots never collide. It is not a random id, because a
 * random one would make the dedupe test vacuous.
 */
const PROCESS_STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

function bootId(): string {
  // `PROCESS_STARTED_AT` is computed ONCE at module load, not per call. Recomputing it drifts
  // by a millisecond or two between calls, which would give the same boot two identities and
  // make the dedupe that is supposed to protect it silently inert.
  return `${telemetryIdentity().installationId}:${PROCESS_STARTED_AT}`;
}

export type DaemonLaunchMode = "daemon" | "desktop" | "dev" | "unknown";

/**
 * Record that this daemon started and is serving.
 *
 * Called AFTER the port is answering, so `startupMs` measures what an operator would call
 * startup. Never on the critical path of the launch itself: backend availability is not a
 * launch condition, and a telemetry refusal here changes nothing about the daemon running.
 */
export function observeDaemonStart(input: {
  startupMs: number;
  schemaUpgraded: boolean;
  launchMode: DaemonLaunchMode;
  now?: number;
}): TelemetryCaptureResult {
  // BEFORE `bootId()`, and that ordering is the whole point rather than an optimisation.
  //
  // `bootId()` reads `telemetryIdentity()`, which MINTS and persists an installation pseudonym
  // on first read. Evaluating it as an argument meant a never-opted-in installation acquired
  // telemetry identity state simply by starting the daemon - `captureTelemetry` then correctly
  // returned `disabled`, but the row was already written. "Records nothing until an operator
  // opts in" has to include the identity, or default-off is a claim rather than a fact.
  //
  // Checked here rather than only inside `capture` because the leak is in building the
  // ARGUMENT, which no guard inside the callee can prevent.
  if (!getTelemetryConfig().enabled) return { kind: "disabled" };
  return captureTelemetry({
    event: DAEMON_STARTED_EVENT,
    source: { kind: "mission.daemon", id: bootId(), revision: 1 },
    actor: SYSTEM_ACTOR,
    facts: {
      startup_ms: Math.max(0, Math.round(input.startupMs)),
      schema_upgraded: input.schemaUpgraded,
      launch_mode: input.launchMode,
    },
    now: input.now,
  });
}

/**
 * Record one event-loop stall the watchdog saw end (`loop-watchdog.ts`).
 *
 * Deduplicates on this boot and the stall's start, so one stall is one fact however it is
 * reported. Checked for `enabled` first for the reason `observeDaemonStart` gives: `bootId()`
 * would otherwise mint an identity on an installation that never opted in.
 */
export function observeLoopStall(input: {
  startedAt: number;
  blockedMs: number;
  p99DelayMs: number;
  maxDelayMs: number;
  capture: "captured" | "rate_limited" | "failed" | "unavailable";
  now?: number;
}): TelemetryCaptureResult {
  if (!getTelemetryConfig().enabled) return { kind: "disabled" };
  const whole = (n: number) => Math.max(0, Math.round(n));
  return captureTelemetry({
    event: DAEMON_LOOP_STALL_EVENT,
    source: { kind: "mission.daemon", id: `${bootId()}:stall:${whole(input.startedAt)}`, revision: 1 },
    actor: SYSTEM_ACTOR,
    facts: {
      duration_ms: whole(input.blockedMs),
      p99_delay_ms: whole(input.p99DelayMs),
      max_delay_ms: whole(input.maxDelayMs),
      capture: input.capture,
    },
    // When the stall ended, not when its record arrived: the worker reports only after it has
    // stopped the profile and closed its session, seconds later, and the exported span would
    // otherwise end - and, with its duration, start - that much too late.
    occurredAt: whole(input.startedAt + input.blockedMs),
    now: input.now,
  });
}

export function observeStorageReconcile(id: number, row: ScheduledReconcile): TelemetryCaptureResult {
  if (!getTelemetryConfig().enabled) return {kind: "disabled"};
  const {detail} = row;
  const drift = row.absDriftBytes;
  return captureTelemetry({
    event: STORAGE_RECONCILED_EVENT, actor: SYSTEM_ACTOR,
    source: {kind: "mission.daemon", id: `storage-reconcile:${id}:${row.startedAt}`, revision: 1},
    facts: {
      duration_ms: Math.max(0, (row.finishedAt ?? row.startedAt) - row.startedAt),
      drift_bp: drift === null ? null : Math.min(10000, Math.round(drift * 10000 / Math.max(1, row.walkedBytes ?? 0))),
      units: detail.adoptedUnits + detail.keptUnits, units_kept: detail.keptUnits,
      unit_walks: detail.unitWalks, unit_walk_ms: detail.unitWalkMs, watcher: detail.watcher,
      outcome: row.outcome, trigger: row.trigger, interval_h: detail.nextIntervalHours,
    },
    occurredAt: row.finishedAt ?? row.startedAt,
  });
}

/**
 * Ask the configured destination whether it will take what this installation sends.
 *
 * Two halves, and both are needed:
 *
 * 1. A real OTLP/HTTP request with an EMPTY metrics payload. Valid protobuf, zero data points,
 *    so it exercises URL, TLS, credential, content-type and receiver routing without inventing
 *    activity. A receiver that answers this will answer a real batch.
 * 2. A captured `mission.telemetry.probe.finished` fact carrying the result, which then travels
 *    the ordinary durable path. So the probe reports connectivity immediately AND proves the
 *    whole pipeline on the next drain.
 *
 * The returned trace id is the per-profile scoped one, which is what an operator can actually
 * search for in the trace backend. Handing back the internal id would be a link that never
 * resolves.
 */
export async function runTelemetryProbe(
  profile: TelemetryProfileId,
  deps: Partial<DeliveryDeps> = {},
): Promise<TelemetryProbeResult> {
  const config = getTelemetryConfig();
  const destination = profile === "user" ? config.user : config.product;
  const endpoint = destination.endpoint;

  if (profile === "local" || !profileIsExporting(config, profile) || endpoint.trim() === "") {
    return {
      profile,
      outcome: "not_configured",
      latencyMs: 0,
      detail:
        profile === "local"
          ? "Local-only collection has no endpoint to probe."
          : "This destination is not enabled, has no endpoint, or is paused.",
      traceId: null,
    };
  }

  const resolved: DeliveryDeps = {
    fetch: deps.fetch ?? ((...args) => globalThis.fetch(...args)),
    now: deps.now ?? Date.now,
    // An operator-initiated probe is not part of the export cycle, so shutdown's cancellation
    // does not reach it. Its own request timeout is the bound.
    abort: deps.abort ?? null,
  };
  // Under the destination's export shape, so the probe arrives with the same constant host
  // attribute its batches do and never mints a host of its own.
  const resource = { ...resourceAttributes(), ...exportShape(destination.exportShape).resourceAttributes };
  const body = serializeMetrics({ resource, scope: TELEMETRY_SCOPE, metrics: [] });

  const started = resolved.now();
  const outcome = await send(
    signalUrl(endpoint, "metrics"),
    "metrics",
    body,
    profile,
    resolved,
    destination.networkGate,
  );
  // AFTER the request, not before it. `occurredAt` is the moment the operation finished, and
  // the exported span is reconstructed as `[occurredAt - duration, occurredAt]`, so stamping it
  // with a clock read at the top of this function put the whole span before the probe began -
  // by the full round trip, which for an unreachable endpoint is the 10s timeout. That is
  // exactly the case an operator is most likely to be looking at. `observeDaemonStart` already
  // measures this way; this brings the probe in line with it.
  const finishedAt = resolved.now();
  const latencyMs = Math.max(0, finishedAt - started);

  const result: TelemetryProbeResult["outcome"] =
    outcome.kind === "accepted"
      ? "accepted"
      : outcome.kind === "retry" || outcome.kind === "waiting"
        ? "unreachable"
        : "refused";
  const detail =
    outcome.kind === "accepted"
      ? (outcome.message ?? "The endpoint accepted an OTLP/HTTP request.")
      : outcome.detail;

  const captured = captureTelemetry({
    event: TELEMETRY_PROBE_EVENT,
    // Per INVOCATION, not per millisecond. Keying the dedupe identity on `Date.now()` meant two
    // probes for the same profile in the same millisecond - a double click, or two clients -
    // collided: the second came back `duplicate`, so its `traceId` was null even while its
    // outcome said accepted, and its real result was never journaled. Unlike every other loss
    // in this facility, nothing counted it, because from the store's point of view nothing was
    // lost. A probe is a distinct operator-initiated operation every time it runs, so there is
    // no idempotency here for a shared identity to protect.
    source: { kind: "mission.telemetry", id: `probe:${profile}:${started}:${newSpanId()}`, revision: 1 },
    actor: { kind: "human", origin: "dashboard", basis: "app_context" },
    facts: { profile, outcome: result, latency_ms: Math.round(latencyMs) },
    occurredAt: finishedAt,
    now: finishedAt,
  });

  // Straight off this capture's own result. Nothing else in the process can substitute a
  // different operation's ids between the capture and the read, because there is no longer a
  // read: the correlation travels with the acceptance.
  const correlation = captured.kind === "accepted" ? captured.correlation : null;
  return {
    profile,
    outcome: result,
    latencyMs: Math.round(latencyMs),
    detail,
    traceId: correlation
      ? scopedTraceId(profile, profileSalt(profile), correlation.traceId)
      : null,
  };
}

/**
 * Register the daemon as a telemetry source.
 *
 * `recovers` is empty and `unrecoverable` is not, and that honesty is required rather than
 * decorative: a daemon that crashed before capturing its own start cannot reconstruct that
 * start later, because nothing durable records when a previous process began serving. P1 makes
 * every source say what it can and cannot rebuild, precisely so the next phase does not assume
 * a reconciliation exists where none does.
 */
const DAEMON_SOURCE = {
  id: "mission.daemon",
  recovers: [],
  unrecoverable: [
    "A start that crashed before capture. Nothing durable records when a previous daemon began serving.",
  ],
  maxScanPerTick: 0,
} as const;

const PROBE_SOURCE = {
  id: "mission.telemetry",
  recovers: [],
  unrecoverable: [
    "A probe whose result was never captured. It is an operator action, not a durable record.",
  ],
  maxScanPerTick: 0,
} as const;

/**
 * Module CONSTANTS rather than literals built per call, because `registerTelemetrySource`
 * refuses a second, different registration of the same id. Building a fresh object each time
 * would make the second call look like a competing owner trying to take the namespace.
 */
export function registerDaemonTelemetrySource(): void {
  registerTelemetrySource(DAEMON_SOURCE);
  registerTelemetrySource(PROBE_SOURCE);
}
