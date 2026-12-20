import { REMOTE_CONTROL_FLAG_ID, RESIDENT_LOOP_SETTINGS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { residentLoopScheduleFields } from "@shared/resident-loop-schedule.ts";
import { ResidentScheduleSectionSchema } from "@shared/resident-schedule.ts";
import { isSystemResident, residentRemoteControlOn, ResidentWakeDelaySecondsSchema, type ResidentProfile } from "@shared/residents.ts";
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

/** The stable key of "Remote Control on while running" (`docs/session-settings-inventory.md`). */
export const RESIDENT_REMOTE_CONTROL_SETTING_KEY = "residents.remoteControl.onWhileRunning";

/**
 * "Remote Control on while running" for every live profile resident, Copilot excluded (D27): one
 * key whose value maps each profile id to whether its current revision turns Remote Control on.
 *
 * Readable by any session through `mission_settings`, and never writable through it: it exposes
 * the session to every device signed in to the operator's claude.ai account (source plan 5.2), so
 * no agent, including one a phone user is steering, may turn it on. The operator changes it in the
 * resident profile editor (Authority), where saving it on asks for confirmation, and the profile
 * routes refuse anyone else turning it on. Offered while the `remote-control` preview is on.
 */
export function residentRemoteControlSettings(): SettingDescriptor[] {
  if (!featureEnabled(REMOTE_CONTROL_FLAG_ID)) return [];
  return [{
    key: RESIDENT_REMOTE_CONTROL_SETTING_KEY,
    label: "Resident Remote Control on while running",
    keywords: ["resident", "remote control", "phone", "claude.ai", "claude app", "while running"],
    access: "read-only",
    read: () => Object.fromEntries(listLiveResidentProfiles()
      .filter((profile) => !isSystemResident(profile))
      .map((profile) => [profile.id, residentRemoteControlOn(profile.settings)])),
  }];
}
