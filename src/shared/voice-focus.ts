import { z } from "zod";
import {
  VOICE_FOCUS_HOSTS,
  VOICE_FOCUS_ZONES,
  type VoiceFocusTargetReport,
} from "./voice-focus-runtime.ts";

export const VoiceFocusTargetReportSchema: z.ZodType<VoiceFocusTargetReport> = z.object({
  host: z.enum(VOICE_FOCUS_HOSTS),
  cardId: z.string().min(1).max(256),
  priority: z.number().int().min(1).max(4),
  zone: z.enum(VOICE_FOCUS_ZONES).optional(),
}).strict();
