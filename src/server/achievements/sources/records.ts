// Discovery and craft achievements derivable from records the daemon already keeps.
//
// Each is its own source, so each backfills on its own the first time achievements are on after it
// ships, and one whose query fails never holds back the others. The same query (in
// `record-queries.ts`) serves the backfill and every live re-read. A source re-reads its records
// after the registry event that accompanies the write it counts, or, for a write that raises no
// event (a voice delivery, a spoken message's answer, a YOLO merge, a merge stamp), after that
// write notes achievement activity. Once its achievement is unlocked a source reads nothing more.

import type { DatabaseSync } from "node:sqlite";
import type { ServerEvent } from "@shared/types.ts";
import { unlockedKeys } from "../store.ts";
import type { AchievementSource, AchievementSourceReading } from "../tracker.ts";
import {
  allStationsAnswered,
  authoredWorkflowRan,
  crossRepositoryShipped,
  ensembleCompleted,
  OPERATOR_REPORT_READS,
  operatorAnswered,
  operatorReadReport,
  operatorReviewed,
  ownResidentProfile,
  phasedPlanShipped,
  planApprovedAtFirstRevision,
  reportPublished,
  REVIEWED_KINDS,
  REVIEWED_STATUSES,
  scheduleCreated,
  scheduledTaskMerged,
  spokenMessageDelivered,
  stackLanded,
  taskSourceFiledWork,
  yoloMerged,
} from "./record-queries.ts";

interface RecordAchievement {
  /** The one-off's catalogue id and unlock key. Its source id is `records:<key>`, persisted: never renamed. */
  key: string;
  /** Whether the records hold what earns it. */
  earned(db: DatabaseSync): boolean;
  /**
   * The registry events that accompany the write it counts. Writes that raise no event note
   * achievement activity instead, which re-reads every source; those return false here.
   */
  triggers(event: ServerEvent): boolean;
}

const never = () => false;

const RECORD_ACHIEVEMENTS: readonly RecordAchievement[] = [
  {
    key: "bring-your-own-work",
    earned: taskSourceFiledWork,
    triggers: (event) => event.type === "task_upsert" && event.task.source !== null,
  },
  {
    key: "reviewer",
    earned: operatorReviewed,
    triggers: (event) => event.type === "review_upsert"
      && REVIEWED_KINDS.includes(event.review.kind) && REVIEWED_STATUSES.includes(event.review.status),
  },
  {
    key: "answered",
    earned: operatorAnswered,
    triggers: (event) => event.type === "review_upsert" && event.review.kind === "input" && event.review.status === "answered",
  },
  {
    key: "read-the-report",
    earned: operatorReadReport,
    triggers: (event) => event.type === "report_upsert"
      && event.report.readBy !== null && OPERATOR_REPORT_READS.includes(event.report.readBy),
  },
  {
    key: "archivist",
    earned: reportPublished,
    triggers: (event) => event.type === "report_upsert" && event.report.publishedArchiveKey !== null,
  },
  // A voice delivery raises no event: `settleDeliveredPendingTurn` notes activity.
  { key: "speak-up", earned: spokenMessageDelivered, triggers: never },
  // Neither a voice delivery nor the stamp of its answer (`settleFinal` in
  // `voice/direct-answer-records.ts`) raises an event; both note activity.
  { key: "all-stations", earned: allStationsAnswered, triggers: never },
  {
    key: "workflow-author",
    earned: authoredWorkflowRan,
    triggers: (event) => event.type === "workflow_run_upsert" && event.run.status === "completed",
  },
  {
    key: "ensemble-conductor",
    earned: ensembleCompleted,
    triggers: (event) => event.type === "ensemble_upsert" && event.ensemble.status === "completed",
  },
  {
    key: "on-the-calendar",
    earned: scheduleCreated,
    triggers: (event) => event.type === "schedule_upsert",
  },
  // A merge stamp raises no event: `markWorkEpisodeMerged` and its siblings note activity. The
  // autopilot half of Standing orders is a live source of its own.
  { key: "standing-orders", earned: scheduledTaskMerged, triggers: never },
  {
    key: "your-own-resident",
    earned: ownResidentProfile,
    triggers: (event) => event.type === "resident_profile_upsert" && event.profile.builtin !== true,
  },
  // A YOLO merge raises no event: `maybeMerge` in `shipping/merge.ts` notes activity.
  { key: "trusted-hands", earned: yoloMerged, triggers: never },
  {
    key: "right-first-time",
    earned: planApprovedAtFirstRevision,
    triggers: (event) => event.type === "review_upsert" && event.review.kind === "plan-decisions" && event.review.status === "answered",
  },
  { key: "stack-landed", earned: stackLanded, triggers: never },
  // Merge stamps note activity; a task reaching done after its merges is read again too.
  {
    key: "cross-repository-ship",
    earned: crossRepositoryShipped,
    triggers: (event) => event.type === "task_upsert" && event.task.status === "done",
  },
  { key: "plan-to-production", earned: phasedPlanShipped, triggers: never },
];

/** Read one achievement, skipping the query once it is unlocked. */
function reading(achievement: RecordAchievement, db: DatabaseSync): AchievementSourceReading {
  if (unlockedKeys(db).has(achievement.key)) return {};
  return achievement.earned(db) ? { keys: [achievement.key] } : {};
}

export const RECORD_SOURCES: readonly AchievementSource[] = RECORD_ACHIEVEMENTS.map((achievement) => ({
  id: `records:${achievement.key}`,
  keys: [achievement.key],
  backfill: (db) => reading(achievement, db),
  live(context) {
    context.watch((db) => reading(achievement, db), achievement.triggers);
  },
}));
