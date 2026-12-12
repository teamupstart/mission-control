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
import type { CopilotStatus } from "@shared/copilot.ts";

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
