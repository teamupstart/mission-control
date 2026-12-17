import type { ResidentProfileOverrides } from "./resident-overrides.ts";
import type { ResidentProfileRevision } from "./residents.ts";

const LIVE_LOOP_FIELDS = ["delaySeconds"] as const;
type LiveLoop = Pick<ResidentProfileRevision["loop"], typeof LIVE_LOOP_FIELDS[number]>;

export type ResidentLoopScheduleFields = Pick<ResidentProfileRevision, "schedule"> & { loop: LiveLoop };
export type ResidentLoopScheduleEdit = Pick<ResidentLoopScheduleFields, "schedule"> & LiveLoop;

type ScheduleOverrides = Pick<ResidentProfileOverrides, "schedule"> & { loop?: Partial<LiveLoop> };

export function residentLoopScheduleFields(settings: ResidentLoopScheduleFields): ResidentLoopScheduleFields;
export function residentLoopScheduleFields(settings: ScheduleOverrides): ScheduleOverrides;
export function residentLoopScheduleFields({ schedule, loop }: ScheduleOverrides): ScheduleOverrides {
  const liveLoop: Partial<LiveLoop> = {};
  for (const field of LIVE_LOOP_FIELDS) {
    const value = loop?.[field];
    if (value !== undefined) liveLoop[field] = value;
  }
  return {
    ...(schedule && { schedule }),
    ...(Object.keys(liveLoop).length > 0 && { loop: liveLoop }),
  };
}

/** Replace live fields while preserving the rest of the profile or overrides. */
export function withResidentLoopSchedule(settings: ResidentProfileRevision, fields: ResidentLoopScheduleFields): ResidentProfileRevision;
export function withResidentLoopSchedule(settings: ResidentProfileOverrides, fields: ScheduleOverrides): ResidentProfileOverrides;
export function withResidentLoopSchedule(
  settings: ResidentProfileRevision | ResidentProfileOverrides,
  fields: ScheduleOverrides,
): ResidentProfileRevision | ResidentProfileOverrides {
  const { schedule: _schedule, ...rest } = settings;
  const loop: NonNullable<ResidentProfileOverrides["loop"]> = { ...rest.loop };
  for (const field of LIVE_LOOP_FIELDS) delete loop[field];
  const live = residentLoopScheduleFields(fields);
  return { ...rest, ...live, loop: { ...loop, ...live.loop } };
}
