import type { Handler, Hono } from "hono";
import {
  HOME_DISPATCH_RESIDENT_ACTIONS,
  HomeDispatchResidentActionRequestSchema,
  type HomeDispatchResident,
  type HomeDispatchResidents,
} from "@shared/home-dispatch.ts";
import { sessionModelLabel } from "@shared/model.ts";
import { isSystemResident, residentRunControlRecorded, residentGrantScope, residentLoops, residentNewProfileDefaults, withoutSystemResidents, type ResidentRun, type ResidentRunSummary } from "@shared/residents.ts";
import {
  CliResidentLaunchRequestSchema,
  SESSION_CONTROL_NOT_ALLOWED,
  ResidentProfileCreatedSchema,
  type CliResidentLaunchAnswer,
  type ResidentProfileDefaultsAnswer,
  type ResidentRosterAnswer,
  type ResidentRosterEntry,
  type ResidentRosterStatus,
} from "@shared/home-dispatch-resident-profiles.ts";
import { parseBody } from "../http-body.ts";
import { getResidentProfile as getStoredResidentProfile, residentRunIdentityByRequest } from "../residents/store.ts";
import { resolveCaller } from "./caller.ts";
import { buildInbox, visibleResidents } from "./inbox.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Owner: P9. Residents in the pane (spec 7.24). The list is
// the residents this session can see (its repository's, and those with no repository), the same set the
// inbox shows; an action calls the residents' existing route in process, so the loop's own rules apply.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

/** `GET /dispatch/residents?session=&repo=`. */
export const listResidentsHandler: AppHandler = (deps) => async (c) => {
  const outcome = await resolveCaller(deps, c, { sessionId: c.req.query("session"), repo: c.req.query("repo") });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const { caller } = outcome.resolved;
  if (caller.surface === "cli") return c.json({ error: "residents are listed to a home session" }, 403);
  const visible = visibleResidents(deps, caller);
  // A resident that has a request waiting is in the inbox's `needsYou`: the same answer, never a second count.
  const inbox = buildInbox(deps, outcome.resolved);
  const needing = new Set(
    inbox.needsYou.map((id) => inbox.items.find((i) => i.taskId === id)?.resident?.runId).filter((r): r is string => Boolean(r)),
  );
  // Copilot, the system resident, runs out of sight: the pane lists it no more than the dashboard's
  // drawer, dock or Board does (`withoutSystemResidents`).
  const listed = [...visible.values()].filter(({ run }) => !isSystemResident(run));
  const residents: HomeDispatchResident[] = listed.map(({ run, name, builtIn, repos, identity }) => {
    const sessionId = deps.registry.getTask(run.taskId)?.sessionId;
    const live = sessionId ? deps.registry.getSession(sessionId) : undefined;
    const model = live ? sessionModelLabel(live) : null;
    return {
      runId: run.id,
      taskId: run.taskId,
      name,
      builtIn,
      repos,
      ...identity,
      loopState: run.loopState,
      needsYou: needing.has(run.id),
      iteration: run.iteration,
      nextWakeAt: run.nextWakeAt,
      pauseReason: run.pauseReason,
      wakeReason: run.wakeReason,
      runRequestedAt: run.runRequestedAt,
      contextPercent: live?.meta?.contextPct ?? null,
      costUsd: live?.cost?.costUsd ?? null,
      ...(model ? { model } : {}),
    };
  });
  const body: HomeDispatchResidents = { residents };
  return c.json(body);
};

/** `POST /dispatch/residents/{runId}/{run-now|pause|resume}`. `restart` and `cancel-run-now` are not offered here. */
export const residentActionHandler: AppHandler = (deps, app) => async (c) => {
  const action = c.req.param("action") ?? "";
  if (!(HOME_DISPATCH_RESIDENT_ACTIONS as readonly string[]).includes(action)) {
    return c.json({ error: action + " is not offered from a session" }, 400);
  }
  const parsed = await parseBody(c, HomeDispatchResidentActionRequestSchema);
  if (!parsed.ok) return parsed.res;
  const outcome = await resolveCaller(deps, c, { sessionId: parsed.data.sessionId, cwd: parsed.data.cwd });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const { caller } = outcome.resolved;
  if (caller.surface === "cli") return c.json({ error: "residents are controlled from a home session" }, 403);
  const runId = c.req.param("runId") ?? "";
  const seen = [...visibleResidents(deps, caller).values()].some((r) => r.run.id === runId);
  if (!seen) return c.json({ error: "no resident run this session can see" }, 403);
  const reply = await app.request("/api/residents/runs/" + encodeURIComponent(runId) + "/" + action, {
    method: "POST",
    headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
    body: "{}",
  });
  const body = (await reply.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json(body, reply.status as 200 | 400 | 404 | 409);
};

/**
 * `GET /dispatch/residents/profile-defaults`: what a new profile holds in each field a request
 * leaves out. `mctl resident create` reads it and keeps no copy.
 */
export const profileDefaultsHandler: AppHandler = () => async (c) => {
  const body: ResidentProfileDefaultsAnswer = { defaults: residentNewProfileDefaults() };
  return c.json(body);
};

/**
 * `POST /dispatch/residents/profiles` with `{ settings }`: the dashboard's own create, called in
 * process, so a profile made from the terminal passes the same validation (unique live name, a
 * role, a harness that can run a resident, caps in range) and takes the same defaults. The
 * dashboard's route owns parsing and every refusal, which keep their status and reason here.
 */
export const createProfileHandler: AppHandler = (_deps, app) => async (c) => {
  const reply = await app.request("/api/residents/profiles", {
    method: "POST",
    headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
    body: await c.req.text(),
  });
  const body: unknown = await reply.json().catch(() => ({}));
  if (reply.status !== 201) return c.json(body as Record<string, unknown>, reply.status as 400 | 409 | 503);
  const created = ResidentProfileCreatedSchema.safeParse({ profile: body });
  if (!created.success) return c.json({ error: "the resident service answered a profile this build cannot read" }, 500);
  return c.json(created.data, 201);
};

/** A live run's status as the roster names it. */
function rosterStatus(run: ResidentRunSummary | undefined): ResidentRosterStatus {
  if (!run) return "not-running";
  if (run.loopState === "paused") return "paused";
  if (run.loopState === "waiting") return "standing-by";
  return "running";
}

/**
 * `GET /dispatch/residents/profiles`: every live profile, built-ins included, with the status of
 * its newest live run. One row per profile, never per run, so a name is one line in the roster.
 * An archived profile is not in the registry's catalog, so it is not listed and cannot be started.
 */
export function residentRoster(deps: HomeDispatchDeps): ResidentRosterEntry[] {
  const newest = new Map<string, ResidentRunSummary>();
  for (const run of deps.registry.listResidentRuns()) {
    const seen = newest.get(run.profileId);
    if (!seen || run.createdAt > seen.createdAt) newest.set(run.profileId, run);
  }
  const profiles: ResidentRosterEntry[] = withoutSystemResidents(deps.registry.listResidentProfiles()).map((profile) => {
    const run = newest.get(profile.id);
    const { settings } = profile;
    return {
      id: profile.id,
      name: profile.name,
      builtIn: profile.builtin === true,
      revision: profile.revision,
      mode: residentLoops(settings.loop) ? "loop" : "on-call",
      agent: settings.execution.agent,
      model: settings.execution.model ?? null,
      repository: settings.workspace.defaultRepoRoot,
      allowsSessionControl: settings.authority.controlOtherSessions === true,
      status: rosterStatus(run),
      nextWakeAt: run && run.loopState === "waiting" ? run.nextWakeAt : null,
      runId: run?.id ?? null,
      taskId: run?.taskId ?? null,
    };
  });
  profiles.sort((a, b) => Number(a.builtIn) - Number(b.builtIn) || a.name.localeCompare(b.name));
  return profiles;
}

/** `GET /dispatch/residents/profiles`: the roster, one row per profile. */
export const rosterHandler: AppHandler = (deps) => async (c) => {
  const body: ResidentRosterAnswer = { profiles: residentRoster(deps) };
  return c.json(body);
};

/**
 * `POST /dispatch/residents/profiles/:id/launch`: the dashboard's own launch, called in process
 * with the same validation, pinning and eligibility. The profile's current revision is pinned, and
 * its default repository fills in when the request names none. `controlSessions` is the CLI's
 * explicit grant: it is refused before anything starts unless the profile allows control, and
 * the run records the `cli` surface. It is a second key, so an absent flag never grants.
 */
export const launchProfileHandler: AppHandler = (deps) => async (c) => {
  const residents = deps.residents;
  if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
  const parsed = await parseBody(c, CliResidentLaunchRequestSchema);
  if (!parsed.ok) return parsed.res;
  const profileId = c.req.param("id") ?? "";
  // A request id the daemon already holds is a replay of a launch that exists: it is answered from
  // that reservation, never re-judged against the profile as it reads now (an edit or archive while
  // the run was starting must not turn the poll into a refusal). Only a new launch is checked.
  const known = residentRunIdentityByRequest(parsed.data.requestId);
  const replay = known !== null;
  // An archived profile has left the live registry, but its stored row still names the launch's answer.
  const profile = deps.registry.getResidentProfile(profileId) ?? (replay ? getStoredResidentProfile(profileId) ?? undefined : undefined);
  if (!replay) {
    if (!profile || profile.archivedAt !== null) return c.json({ error: "no such resident profile" }, 404);
    if (parsed.data.controlSessions && residentGrantScope(profile.settings.authority) !== "control") {
      return c.json({ error: SESSION_CONTROL_NOT_ALLOWED }, 409);
    }
  }
  if (!profile) return c.json({ error: "no such resident profile" }, 404);
  const { defaultRepoRoot, additionalRepoRoots } = profile.settings.workspace;
  // A replay that omitted the repository reads the spelling the reservation recorded, never the
  // profile's default as it reads now; only an explicit, different repository is a different launch.
  const omitted = parsed.data.repoRoot === undefined;
  const repoRoot = omitted ? (known ? known.repoSpelling || null : defaultRepoRoot) : parsed.data.repoRoot ?? null;
  const extras = omitted && repoRoot !== null ? (known ? known.extraRepoSpellings : additionalRepoRoots) : [];
  const outcome = await residents.launch(
    profile.id,
    {
      repoRoot,
      additionalRepoRoots: extras,
      ...(parsed.data.instructions !== undefined ? { instructions: parsed.data.instructions } : {}),
      requestId: parsed.data.requestId,
      answerWhen: "settled",
    },
    { cliControlGrant: parsed.data.controlSessions },
  );
  const answer = (state: CliResidentLaunchAnswer["state"], run: ResidentRun, error: string | null): CliResidentLaunchAnswer => {
    // Control is on only once the Registry applied the grant (its identity is recorded); a launch that
    // is authorized but not yet applied reports `controlPending` and `controlSessions: false`.
    const authorized = run.control.authorizedAt !== null;
    const granted = authorized && residentRunControlRecorded(run.control);
    return {
      state,
      profileId: profile.id,
      profileName: profile.name,
      revision: run.profileRevision,
      runId: run.id,
      taskId: run.taskId,
      callSign: deps.registry.getTask(run.taskId)?.callSign ?? null,
      mode: residentLoops(run.settings.loop) ? "loop" : "on-call",
      repository: run.workspaceDir !== null ? null : deps.registry.getTask(run.taskId)?.repoRoot ?? repoRoot,
      controlSessions: granted,
      controlPending: authorized && !granted,
      controlSurface: authorized ? run.controlSurface ?? "desktop" : null,
      error,
    };
  };
  // Every answer that names a run is a 200 the CLI reads by `state`; a refusal before a run exists
  // keeps the dashboard's status and reason.
  if ("result" in outcome) {
    const { result } = outcome;
    return c.json(answer(result.state, result.run, result.state === "failed" ? result.error : null));
  }
  return c.json({ error: outcome.error }, outcome.status);
};
