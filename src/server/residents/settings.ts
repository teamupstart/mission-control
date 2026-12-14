import { RESIDENT_LOOP_SETTINGS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { residentLoopScheduleFields } from "@shared/resident-loop-schedule.ts";
import { ResidentScheduleSectionSchema } from "@shared/resident-schedule.ts";
import { ResidentWakeDelaySecondsSchema, type ResidentProfile } from "@shared/residents.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { Registry } from "../registry.ts";
import { InvalidSettingValue, type SettingDescriptor } from "../settings-dispatcher.ts";
import type { ResidentManager } from "./manager.ts";
import { listLiveResidentProfiles, residentRunForTask } from "./store.ts";

const scheduleFields = ResidentScheduleSectionSchema.shape;
const LoopScheduleSettingSchema = ResidentScheduleSectionSchema.safeExtend({
  enabled: scheduleFields.enabled.removeDefault(),
  days: scheduleFields.days.removeDefault(),
  start: scheduleFields.start.removeDefault(),
  end: scheduleFields.end.removeDefault(),
  timeZone: scheduleFields.timeZone.removeDefault().refine(zone => zone === null || !/^[+-]/.test(zone)),
  delaySeconds: ResidentWakeDelaySecondsSchema.min(60),
}).strict().refine(schedule => schedule.end >= schedule.start, {
  path: ["end"],
  message: "End must follow start. Use matching times for an all-day window.",
});

function loopSchedule({ settings }: ResidentProfile) {
  const { schedule, loop } = residentLoopScheduleFields(settings);
  return { ...schedule, ...loop };
}

export function residentLoopSettings(
  manager: Pick<ResidentManager, "updateLoopSchedule">, registry: Pick<Registry, "getSession" | "taskForSession">, caller: string,
): SettingDescriptor[] {
  if (!featureEnabled(RESIDENT_LOOP_SETTINGS_FLAG_ID)) return [];
  const session = registry.getSession(caller);
  const task = session && registry.taskForSession(caller, session.cwd);
  const run = task?.kind === "resident" && task.sessionId === caller ? residentRunForTask(task.id)?.run : undefined;
  const writableProfileId = run?.endedAt === null && run.launchState === "launched" ? run.profileId : undefined;

  return listLiveResidentProfiles().map(profile => {
    const metadata = {
      key: `residents.${profile.id}.loopSchedule`,
      label: `${profile.name} loop schedule`,
      keywords: ["resident", "active days", "active hours", "time zone", "wake interval", "wake cadence"],
    };
    if (profile.id !== writableProfileId) {
      return { ...metadata, access: "read-only", read: () => loopSchedule(profile) };
    }
    return {
      ...metadata, access: "read-write", replacement: "composite", schema: LoopScheduleSettingSchema,
      read: () => ({ value: loopSchedule(profile), revision: String(profile.revision) }),
      write(value) {
        const { delaySeconds, ...schedule } = LoopScheduleSettingSchema.parse(value);
        const result = manager.updateLoopSchedule(profile.id, profile.revision, { schedule, delaySeconds });
        if (!result.ok && result.status === 400) throw new InvalidSettingValue();
        if (!result.ok) throw new Error("The resident profile could not be saved.");
        return loopSchedule(result.profile);
      },
    };
  });
}
