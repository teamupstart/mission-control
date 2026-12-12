import type {
  CreateResidentMcpServer,
  ResidentMcpCatalog,
  ResidentMcpCustomServerView,
  UpdateResidentMcpServer,
} from "@shared/resident-mcp.ts";
import type { ResidentSkillIndex, ResidentSkillSources } from "@shared/resident-skills.ts";
import { actionFetch } from "../lib/experience.ts";
import type { ResidentProfile, ResidentProfileRevision } from "@shared/residents.ts";
import type { ResidentProfileOverrides, ResidentProfileOverridesView } from "@shared/resident-overrides.ts";
import type {
  CopilotDashboardFeature,
  CopilotLearnerView,
  CopilotSettingsOverride,
  CopilotStatus,
} from "@shared/copilot.ts";
import { copilotSettingsOverride } from "@shared/resident-overrides.ts";

/** A refused profile write, carrying the current profile when the daemon sent one. */
export class ResidentRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly profile: ResidentProfile | null,
  ) {
    super(message);
  }
}

async function residentRequest<T>(path: string, init: RequestInit): Promise<T> {
  const response = await actionFetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  const body = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    profile?: ResidentProfile;
  };
  if (!response.ok) {
    throw new ResidentRequestError(
      body.error ?? `Resident request failed (${response.status})`,
      response.status,
      body.profile ?? null,
    );
  }
  return body;
}

export function createResidentProfile(settings: ResidentProfileRevision): Promise<ResidentProfile> {
  return residentRequest<ResidentProfile>("/api/residents/profiles", {
    method: "POST",
    body: JSON.stringify({ settings }),
  });
}

export function updateResidentProfile(
  id: string,
  expectedRevision: number,
  settings: ResidentProfileRevision,
): Promise<ResidentProfile> {
  return residentRequest<ResidentProfile>(`/api/residents/profiles/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision, settings }),
  });
}

export function archiveResidentProfile(id: string, expectedRevision: number): Promise<ResidentProfile> {
  return residentRequest<ResidentProfile>(`/api/residents/profiles/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision }),
  });
}

export type ResidentControlAction = "pause" | "resume" | "run-now" | "cancel-run-now" | "restart";
/** `expectedRevision` (restart only): refuse unless the replacement would launch exactly this revision. */
export function controlResident(id: string, action: ResidentControlAction, expectedRevision?: number): Promise<unknown> {
  return residentRequest(`/api/residents/runs/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    ...(expectedRevision !== undefined ? { body: JSON.stringify({ expectedRevision }) } : {}),
  });
}
export function fetchResidentSkills(): Promise<ResidentSkillIndex> {
  return residentRequest("/api/residents/skills", { method: "GET" });
}
export function rescanResidentSkills(): Promise<ResidentSkillIndex> {
  return residentRequest("/api/residents/skills/rescan", { method: "POST", body: "{}" });
}
export function saveResidentSkillSources(config: ResidentSkillSources, expectedRevision: string): Promise<ResidentSkillIndex> {
  return residentRequest("/api/residents/skill-sources", { method: "PUT", body: JSON.stringify({ config, expectedRevision }) });
}

export function fetchResidentMcpCatalog(): Promise<ResidentMcpCatalog> {
  return residentRequest("/api/residents/mcp-catalog", { method: "GET" });
}
export function refreshResidentMcpCatalog(): Promise<ResidentMcpCatalog> {
  return residentRequest("/api/residents/mcp-catalog/refresh", { method: "POST", body: "{}" });
}
export function createResidentMcpServer(input: CreateResidentMcpServer): Promise<ResidentMcpCustomServerView> {
  return residentRequest("/api/residents/mcp-servers", { method: "POST", body: JSON.stringify(input) });
}
export function updateResidentMcpServer(id: string, input: UpdateResidentMcpServer): Promise<ResidentMcpCustomServerView> {
  return residentRequest(`/api/residents/mcp-servers/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
}
export function deleteResidentMcpServer(id: string, expectedRevision: number): Promise<{ ok: true }> {
  return residentRequest(`/api/residents/mcp-servers/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision }),
  });
}

export interface ResidentStateView { directory: string; files: Array<{ path: string }> }
export function fetchResidentState(id: string): Promise<ResidentStateView> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/state`, { method: "GET" });
}
export function fetchResidentStateFile(id: string, path: string): Promise<{ text: string }> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/state/file?path=${encodeURIComponent(path)}`, { method: "GET" });
}
export function resetResidentState(id: string): Promise<{ ok: true }> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/state/reset`, { method: "POST", body: JSON.stringify({ confirm: true }) });
}

/** A system resident's shipped defaults and the operator's overrides on them (C5). */
export function fetchResidentOverrides(id: string): Promise<ResidentProfileOverridesView> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/overrides`, { method: "GET" });
}
export function saveResidentOverrides(
  id: string,
  expectedRevision: number,
  expectedOverridesRevision: number,
  overrides: ResidentProfileOverrides,
): Promise<ResidentProfileOverridesView> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/overrides`, {
    method: "PUT",
    body: JSON.stringify({ expectedRevision, expectedOverridesRevision, overrides }),
  });
}
/** Reset to defaults: remove every override. */
export function resetResidentOverrides(
  id: string,
  expectedRevision: number,
  expectedOverridesRevision: number,
): Promise<ResidentProfileOverridesView> {
  return residentRequest(`/api/residents/profiles/${encodeURIComponent(id)}/overrides`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision, expectedOverridesRevision }),
  });
}
export function fetchCopilotStatus(): Promise<CopilotStatus> {
  return residentRequest("/api/copilot/status", { method: "GET" });
}
/** The console's Try again: start Copilot afresh after its supervisor stopped relaunching. */
export function restartCopilot(): Promise<CopilotStatus> {
  return residentRequest("/api/copilot/restart", { method: "POST", body: "{}" });
}

// ---- Copilot's memory (Phase 4, `docs/copilot.md#memory`) ----

const COPILOT_PROFILE = "builtin:copilot";

/** What Copilot knows about you, the pending tip and the teaching level. */
export function fetchCopilotLearner(): Promise<CopilotLearnerView> {
  return residentRequest("/api/copilot/learner", { method: "GET" });
}
/** Forget one row of What Copilot knows about you. */
export function forgetCopilotMemory(kind: "lesson" | "tip" | "preference", id: string): Promise<{ ok: true }> {
  return residentRequest("/api/copilot/learner/forget", { method: "POST", body: JSON.stringify({ kind, id }) });
}
/** The tip card's Show me, Not now and Don't suggest this. */
export function copilotTipAction(ruleId: string, action: "show" | "hide" | "dismiss"): Promise<{ ok: true }> {
  return residentRequest(`/api/copilot/tips/${encodeURIComponent(ruleId)}`, { method: "POST", body: JSON.stringify({ action }) });
}
/** A feature use only a dashboard window sees. Rejects on a refusal, so the caller reports it again. */
export async function reportCopilotFeatureUseRequest(feature: CopilotDashboardFeature): Promise<void> {
  const response = await actionFetch("/api/copilot/feature-use", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ feature }),
  });
  if (!response.ok) throw new Error(`feature use not recorded (${response.status})`);
}
/** Reset Copilot's memory: completes its run, clears its state folder and launches it again. */
export function resetCopilotMemory(): Promise<{ ok: true }> {
  return resetResidentState(COPILOT_PROFILE);
}

/**
 * Change Copilot's own settings from the console menu, through the overrides route (C5): `patch`
 * replaces the Copilot keys it names, and `dailyWake` sets the profile loop's on/off. Every other
 * override is kept.
 */
export async function updateCopilotSettings(patch: CopilotSettingsOverride & { dailyWakeOn?: boolean }): Promise<ResidentProfileOverridesView> {
  const view = await fetchResidentOverrides(COPILOT_PROFILE);
  const { dailyWakeOn, ...settings } = patch;
  const current = copilotSettingsOverride(view.overrides);
  // `tips` and `dailyWake` are objects: a patch naming one field keeps the others (Quiet mode keeps perDay).
  const merged: CopilotSettingsOverride = {
    ...current,
    ...settings,
    ...(settings.tips ? { tips: { ...current.tips, ...settings.tips } } : {}),
    ...(settings.dailyWake ? { dailyWake: { ...current.dailyWake, ...settings.dailyWake } } : {}),
  };
  const next: ResidentProfileOverrides = { ...view.overrides, ...copilotSettingsOverride(merged) };
  if (dailyWakeOn !== undefined) {
    const loop = { ...view.overrides.loop };
    // On is the shipped default: stating it would only pin it.
    if (dailyWakeOn === view.defaults.loop.enabled) delete loop.enabled;
    else loop.enabled = dailyWakeOn;
    next.loop = loop;
  }
  return saveResidentOverrides(COPILOT_PROFILE, view.revision, view.overridesRevision, next);
}
