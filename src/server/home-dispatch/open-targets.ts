import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { OpenTarget, OpenTargetList } from "@shared/home-dispatch-open.ts";
import type { Session, Task } from "@shared/types.ts";
import { taskKindTakesCallSign } from "@shared/voice-names.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { listAllOpenWorkStreams } from "../work-streams/store.ts";
import { sessionRowState } from "./session-list.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/open-targets`: the read behind `mctl open`. Sessions first, then the tasks no
// session stands for (a backlog task has none), then resident profiles, then open work streams
// (when enabled). A task that has a session is that session, and a resident's task is its profile,
// so no item is listed twice. Nothing here writes.

const distinct = (names: ReadonlyArray<string | null | undefined>, not: string): string[] => [
  ...new Set(names.filter((n): n is string => typeof n === "string" && n !== "" && n !== not)),
];

function sessionTarget(session: Session, needsYou: ReadonlySet<string>): OpenTarget {
  const callSign = sessionCallSign({ task: session.task ?? null });
  const name = callSign ?? session.name;
  // The task title too, so a title that resolved while the task sat in the backlog still resolves
  // once a session works it and the task stops being listed on its own.
  const aliases = distinct([callSign, session.name, session.task?.title], name);
  const state = sessionRowState(session).replace(/_/g, " ");
  return {
    kind: "session",
    id: session.id,
    name,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(session.task ? { taskId: session.task.id } : {}),
    detail: `${AGENT_IDENTITY[session.agent].label}, ${state}`,
    ...(needsYou.has(session.id) ? { needsYou: true } : {}),
  };
}

function taskTarget(task: Task): OpenTarget {
  const callSign = taskKindTakesCallSign(task.kind) ? task.callSign : null;
  const aliases = distinct([callSign], task.title);
  return {
    kind: "task",
    id: task.id,
    name: task.title,
    ...(aliases.length > 0 ? { aliases } : {}),
    detail: `${task.status} task`,
  };
}

function workStreamTargets(deps?: HomeDispatchDeps): OpenTarget[] {
  if (!featureEnabled(WORK_STREAMS_FLAG_ID)) return [];
  deps?.workStreams?.ensureReady();
  return [
    { kind: "stream", id: "default", name: WORK_STREAM_DEFAULT_NAME, detail: "work stream" },
    ...listAllOpenWorkStreams().map((record): OpenTarget => ({
      kind: "stream",
      id: record.id,
      name: record.name,
      detail: "work stream",
    })),
  ];
}

/** Builds the list from the registry. Pure over the registry's own reads, so a test needs no daemon. */
export function openTargets(registry: HomeDispatchDeps["registry"], deps?: HomeDispatchDeps): OpenTargetList {
  const needsYou = registry.sessionsNeedingYou();
  const sessions = registry.sessionList();
  const sessionTasks = new Set(sessions.flatMap((s) => (s.task ? [s.task.id] : [])));
  const residentTasks = new Set(registry.listResidentRuns().map((run) => run.taskId));
  const tasks = registry
    .listTasks()
    .filter((task) => task.kind !== "resident" && !sessionTasks.has(task.id) && !residentTasks.has(task.id));
  const profiles = registry.listResidentProfiles().filter((profile) => profile.archivedAt === null);
  return {
    targets: [
      ...sessions.map((session) => sessionTarget(session, needsYou)),
      ...tasks.map(taskTarget),
      ...profiles.map((profile): OpenTarget => ({
        kind: "profile",
        id: profile.id,
        name: profile.name,
        detail: profile.builtin ? "built-in resident profile" : "resident profile",
      })),
      ...workStreamTargets(deps),
    ],
  };
}

/** `GET /dispatch/open-targets`. */
export const openTargetsHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => (c) =>
  c.json(openTargets(deps.registry, deps));
